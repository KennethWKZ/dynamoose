import CustomError from "../Error";
import ModelStore from "../ModelStore";
import {Schema, SchemaDefinition, DynamoDBSetTypeResult, ValueType, IndexItem, TableIndex} from "../Schema";
import {Item as ItemCarrier, ItemSaveSettings, ItemSettings, ItemObjectFromSchemaSettings, AnyItem, returnedByDynamo, itemFromDynamoResponse} from "../Item";
import utils from "../utils";
import ddb from "../aws/ddb/internal";
import Internal from "../Internal";
import {Serializer, SerializerOptions} from "../Serializer";
import {Condition, ConditionInitializer} from "../Condition";
import {Scan, Query} from "../ItemRetriever";
import {CallbackType, DeepPartial, ObjectType, FunctionType, ItemArray, ModelType, KeyObject, InputKey} from "../General";
import {PopulateItems} from "../Populate";
import {AttributeMap} from "../Types";
import * as DynamoDB from "@aws-sdk/client-dynamodb";
import {GetTransactionInput, CreateTransactionInput, DeleteTransactionInput, UpdateTransactionInput, ConditionTransactionInput} from "../Transaction";
import {applyExpiresToSchemas, Table, TableExpiresSettings, TableOptionsOptional} from "../Table";
import type from "../type";
import {InternalPropertiesClass} from "../InternalPropertiesClass";
import type {Instance} from "../Instance";
import * as returnValuesOnConditionCheckFailure from "../utils/dynamoose/returnValuesOnConditionCheckFailure";
import returnModel from "../utils/dynamoose/returnModel";
// Instance is required when used, never at load: Instance creates its default instance at load, which defines a class extending Table. Required here at load,
// a program whose first dynamoose module is Table (Table loads Model) would reach Instance while Table is still loading, and fail with
// "Class extends value undefined is not a constructor or null".
const defaultInstance = (): Instance => require("../Instance").Instance.default;

// DynamoDB takes at most 100 keys in a `BatchGetItem` request and 25 requests in a `BatchWriteItem` request, so a larger batch is sent as several requests, `concurrency` at a time (one by default), and their responses are combined. If a request fails, no more requests are started and its error is thrown; the items of the requests that finished are already read or written.
const BATCH_GET_ITEM_LIMIT = 100;
const BATCH_WRITE_ITEM_LIMIT = 25;
export interface BatchRetryUnprocessedSettings {
	/**
	 * How many times to send the keys or items DynamoDB returns as unprocessed again. Whatever is still unprocessed after the last attempt is returned in `unprocessedKeys` or `unprocessedItems`.
	 */
	attempts: number;
	/**
	 * The base wait in milliseconds before a retry (default `100`). Attempt `n` waits a random time between 0 and `delay * 2^(n - 1)`, but at most 20 seconds, as AWS recommends for unprocessed items.
	 */
	delay?: number;
}
const validRetryUnprocessed = (retry?: BatchRetryUnprocessedSettings): BatchRetryUnprocessedSettings => {
	if (retry === undefined) {
		return {"attempts": 0};
	}
	if (!Number.isInteger(retry?.attempts) || retry.attempts < 0 || retry.delay !== undefined && !(typeof retry.delay === "number" && retry.delay >= 0)) {
		throw new CustomError.InvalidParameter("retryUnprocessed.attempts must be a whole number of 0 or more, and retryUnprocessed.delay a number of milliseconds of 0 or more.");
	}
	return retry;
};
// The longest wait before one retry, so many attempts don't wait for hours.
const MAX_RETRY_WAIT = 20000;
// DynamoDB rejects a request whose key, or a put whose item, has no value for a key attribute of the table, or has NULL or an empty string or binary value for one.
const checkTableKeyValue = (attribute: string, value: DynamoDB.AttributeValue | undefined): void => {
	const problem = utils.dynamoose.emptyKeyValueProblem(value);
	if (problem) {
		throw new CustomError.InvalidParameter(`The key attribute "${attribute}" ${problem}. DynamoDB needs a value for every key attribute of the table, and doesn't allow NULL or an empty string or binary value for one.`);
	}
};
const updateOperators = ["$SET", "$ADD", "$REMOVE", "$DELETE"];
const isUpdateOperator = (key: string, value: any): boolean => updateOperators.includes(key) && typeof value === "object" && value !== null;
// The attribute names an update writes. A name under `$SET`, `$ADD` or `$DELETE` is a key of its object, and under `$REMOVE` an item of its list.
const updateAttributeNames = (updateObj: ObjectType): string[] => Object.entries(updateObj).flatMap(([key, value]) => {
	if (!isUpdateOperator(key, value)) {
		return [key];
	}
	return Array.isArray(value) ? value : Object.keys(value);
});
// The update with each attribute named by an alias (`alias`, `aliases` or `map`) renamed to the attribute, as the update looks up attributes by name.
// Two names for one attribute (an attribute and its alias, in any operator) are rejected, as `Item` rejects them on save, rather than letting the last one win.
const attributeNamesForAliases = (schema: Schema, updateObj: ObjectType): ObjectType => {
	const aliases = schema.getInternalProperties(internalProperties).getMapSettingObject();
	const attributeName = (name: string): string => Object.prototype.hasOwnProperty.call(aliases, name) ? aliases[name] : name;
	const namedBy = new Map<string, string>();
	const claim = (name: string): string => {
		const attribute = attributeName(name);
		if (namedBy.has(attribute)) {
			throw new CustomError.InvalidParameter(`Model.update names attribute "${attribute}" more than once ("${namedBy.get(attribute)}" and "${name}"). Name each attribute once.`);
		}
		namedBy.set(attribute, name);
		return attribute;
	};
	return Object.entries(updateObj).reduce((result: ObjectType, [key, value]) => {
		if (!isUpdateOperator(key, value)) {
			result[claim(key)] = value;
		} else {
			result[key] = Array.isArray(value) ? value.map(claim) : Object.fromEntries(Object.entries(value).map(([name, nameValue]) => [claim(name), nameValue]));
		}
		return result;
	}, {});
};
// The schema whose rules an update follows on a model with several schemas: the one that defines the most of the attribute names the update writes, by name or alias, so an attribute only a later schema defines gets that schema's rules. A tie keeps the first schema.
// When several schemas define as many of those names, the values the update sets break the tie, scored as `schemaForObject` scores an item (`{"value": 5}` follows the schema where `value` is a Number), and then the first one wins.
const schemaForUpdate = (schemas: Schema[], updateObj: ObjectType, correctnessScores: (object: ObjectType) => number[]): Schema => {
	if (schemas.length === 1) {
		return schemas[0];
	}
	const names = updateAttributeNames(updateObj);
	const definedCounts = schemas.map((schema) => {
		const aliases = schema.getInternalProperties(internalProperties).getMapSettingObject();
		return names.filter((name) => schema.attributes().includes(name) || Object.prototype.hasOwnProperty.call(aliases, name)).length;
	});
	const mostDefined = Math.max(...definedCounts);
	const candidates = schemas.map((_, index) => index).filter((index) => definedCounts[index] === mostDefined);
	if (candidates.length === 1) {
		return schemas[candidates[0]];
	}
	// The values the update sets, plain and under `$SET`. An `undefined` value matches no type, so it is left out rather than scoring every schema 0.
	const setValues = Object.entries(updateObj).reduce((result: ObjectType, [key, value]) => {
		const entries = !isUpdateOperator(key, value) ? [[key, value]] : key === "$SET" ? Object.entries(value) : [];
		entries.filter(([, entryValue]) => entryValue !== undefined && entryValue !== type.UNDEFINED).forEach(([name, entryValue]) => {
			result[name] = entryValue;
		});
		return result;
	}, {});
	const scores = correctnessScores(setValues);
	return schemas[candidates.reduce((best, index) => scores[index] > scores[best] ? index : best)];
};
// The same string for two DynamoDB keys only when they name the same item. A number is compared by its exact value and a binary value by its bytes, as DynamoDB does.
// Every item passed in has a value for each key attribute: keys are checked before they are sent, and batchGet asks DynamoDB for the key attributes of the items it returns.
const keyString = (item: AttributeMap, keyAttributes: string[]): string => JSON.stringify(keyAttributes.map((attribute) => {
	const value: any = item[attribute];
	if (value.N !== undefined) {
		return {"N": utils.normalize_number(value.N)};
	}
	if (value.B !== undefined) {
		return {"B": Buffer.from(value.B).toString("base64")};
	}
	return value;
}));
// DynamoDB rejects a batch request that names one key twice. A batch sent as several requests can't be checked by DynamoDB, so it is checked here before any of it is sent.
const checkDuplicateKeys = (keys: AttributeMap[], keyAttributes: string[]): void => {
	const seen = new Set<string>();
	keys.forEach((key) => {
		const string = keyString(key, keyAttributes);
		if (seen.has(string)) {
			throw new CustomError.InvalidParameter(`The batch has more than one request for the key ${JSON.stringify(utils.object.pick(key, keyAttributes))}. DynamoDB rejects a batch with duplicate keys, so none of it was sent.`);
		}
		seen.add(string);
	});
};
interface BatchSendSettings {
	retryUnprocessed?: BatchRetryUnprocessedSettings;
	concurrency?: number;
}
// Runs `run` once for each chunk index, at most `concurrency` at a time. After a failure no more chunks start, and the first error is thrown once the running ones finish.
// `run` gets `stopped`, which is true once any chunk has failed, so a running chunk can stop retrying instead of sending more requests.
async function forEachChunk (count: number, concurrency = 1, run: (index: number, stopped: () => boolean) => Promise<void>): Promise<void> {
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new CustomError.InvalidParameter("concurrency must be a whole number of 1 or more.");
	}
	let next = 0;
	const errors: any[] = [];
	const worker = async (): Promise<void> => {
		while (errors.length === 0 && next < count) {
			const index = next++;
			try {
				await run(index, () => errors.length > 0);
			} catch (error) {
				errors.push(error);
			}
		}
	};
	await Promise.all(Array.from({"length": Math.min(concurrency, count)}, worker));
	if (errors.length > 0) {
		throw errors[0];
	}
}
// Sends a request, then sends what DynamoDB returns as unprocessed again, up to `retry.attempts` times, and returns what is still unprocessed.
// Once another chunk has failed (`stopped`), the batch rejects with that error, so it neither waits for nor sends another retry.
async function sendWithRetries<T> (retry: BatchRetryUnprocessedSettings, request: T, send: (request: T) => Promise<T | undefined>, stopped: () => boolean): Promise<T | undefined> {
	let unprocessed = await send(request);
	for (let attempt = 1; unprocessed && attempt <= retry.attempts && !stopped(); attempt++) {
		await utils.timeout(Math.random() * Math.min(MAX_RETRY_WAIT, (retry.delay ?? 100) * 2 ** (attempt - 1)));
		if (stopped()) {
			break;
		}
		unprocessed = await send(unprocessed);
	}
	return unprocessed;
}
async function batchGetItemInChunks (instance: Instance, tableName: string, params: DynamoDB.BatchGetItemInput, settings: BatchSendSettings, keyAttributes: string[]): Promise<DynamoDB.BatchGetItemOutput> {
	const retry = validRetryUnprocessed(settings.retryUnprocessed);
	// Each chunk sends the request with its own `Keys`, which replace the request's. Spreading the whole request, rather than an object rest without `Keys`, keeps TypeScript's `__rest` helper out of the build.
	const request = params.RequestItems[tableName];
	const {Keys} = request;
	if (Keys.length <= BATCH_GET_ITEM_LIMIT && retry.attempts === 0 && settings.concurrency === undefined) {
		return ddb(instance, "batchGetItem", params);
	}
	if (Keys.length > BATCH_GET_ITEM_LIMIT) {
		checkDuplicateKeys(Keys, keyAttributes);
	}
	const output: DynamoDB.BatchGetItemOutput = {"Responses": {[tableName]: []}, "UnprocessedKeys": {}};
	// Each chunk's unprocessed keys are added to one list, rather than copying the list for every chunk.
	const unprocessedKeys: AttributeMap[] = [];
	await forEachChunk(Math.ceil(Keys.length / BATCH_GET_ITEM_LIMIT), settings.concurrency, async (index, stopped) => {
		const start = index * BATCH_GET_ITEM_LIMIT;
		const unprocessed = await sendWithRetries(retry, {...request, "Keys": Keys.slice(start, start + BATCH_GET_ITEM_LIMIT)}, async (chunk) => {
			const response = await ddb(instance, "batchGetItem", {"RequestItems": {[tableName]: chunk}});
			output.Responses[tableName].push(...response.Responses?.[tableName] ?? []);
			const unprocessedRequest = response.UnprocessedKeys?.[tableName];
			return unprocessedRequest?.Keys?.length > 0 ? unprocessedRequest : undefined;
		}, stopped);
		if (unprocessed) {
			unprocessedKeys.push(...unprocessed.Keys);
			output.UnprocessedKeys[tableName] = {...unprocessed, "Keys": unprocessedKeys};
		}
	});
	return output;
}
async function batchWriteItemInChunks (instance: Instance, tableName: string, params: DynamoDB.BatchWriteItemInput, settings: BatchSendSettings, keyAttributes: string[]): Promise<DynamoDB.BatchWriteItemOutput> {
	const retry = validRetryUnprocessed(settings.retryUnprocessed);
	const requests = params.RequestItems[tableName];
	if (requests.length <= BATCH_WRITE_ITEM_LIMIT && retry.attempts === 0 && settings.concurrency === undefined) {
		return ddb(instance, "batchWriteItem", params);
	}
	if (requests.length > BATCH_WRITE_ITEM_LIMIT) {
		// Two chunks with the same key would be written in an order that isn't known.
		checkDuplicateKeys(requests.map((request) => request.PutRequest?.Item ?? request.DeleteRequest.Key), keyAttributes);
	}
	const output: DynamoDB.BatchWriteItemOutput = {"UnprocessedItems": {}};
	// Each chunk's unprocessed items are added to one list, rather than copying the list for every chunk.
	const unprocessedItems: DynamoDB.WriteRequest[] = [];
	await forEachChunk(Math.ceil(requests.length / BATCH_WRITE_ITEM_LIMIT), settings.concurrency, async (index, stopped) => {
		const start = index * BATCH_WRITE_ITEM_LIMIT;
		const unprocessed = await sendWithRetries(retry, requests.slice(start, start + BATCH_WRITE_ITEM_LIMIT), async (request) => {
			const response = await ddb(instance, "batchWriteItem", {"RequestItems": {[tableName]: request}});
			const unprocessedRequests = response.UnprocessedItems?.[tableName] ?? [];
			return unprocessedRequests.length > 0 ? unprocessedRequests : undefined;
		}, stopped);
		if (unprocessed) {
			unprocessedItems.push(...unprocessed);
			output.UnprocessedItems[tableName] = unprocessedItems;
		}
	});
	return output;
}
const {internalProperties} = Internal.General;

type UpdatePartial<T> =
  | DeepPartial<T>
  | { $SET: DeepPartial<T> }
  | { $ADD: DeepPartial<T> }
  | { $REMOVE: { [K in keyof T]?: null } | string[] }
  | { $DELETE: DeepPartial<T> };

// Transactions
type GetTransactionResult = Promise<GetTransactionInput>;
type CreateTransactionResult = Promise<CreateTransactionInput>;
type DeleteTransactionResult = Promise<DeleteTransactionInput>;
type UpdateTransactionResult = Promise<UpdateTransactionInput>;
type ConditionTransactionResult = Promise<ConditionTransactionInput>;

/**
 * An attribute value of a DynamoDB Stream image in a Lambda event, as `@types/aws-lambda` types it: every property is optional, and a binary value is a base64 string.
 */
export interface StreamAttributeValue {
	B?: string | Uint8Array;
	BS?: (string | Uint8Array)[];
	BOOL?: boolean;
	L?: StreamAttributeValue[];
	M?: {[key: string]: StreamAttributeValue};
	N?: string;
	NS?: string[];
	NULL?: boolean;
	S?: string;
	SS?: string[];
}
// A Lambda event is JSON, so a stream image in it holds binary values as base64 strings. The AWS SDK holds them as bytes, which is what conversion expects.
// `value` is always one attribute value object: `itemFromDynamo` checks with `Item.isDynamoValue`, which checks every list item and map value too, before converting.
const binaryFromBase64 = (value: any): any => {
	if (typeof value.B === "string") {
		return {"B": Buffer.from(value.B, "base64")};
	}
	if (Array.isArray(value.BS)) {
		return {"BS": value.BS.map((binary) => typeof binary === "string" ? Buffer.from(binary, "base64") : binary)};
	}
	if (Array.isArray(value.L)) {
		return {"L": value.L.map(binaryFromBase64)};
	}
	if (value.M && typeof value.M === "object") {
		return {"M": Object.keys(value.M).reduce((map, key) => {
			map[key] = binaryFromBase64(value.M[key]);
			return map;
		}, {})};
	}
	return value;
};

export interface GetTransaction {
	(key: InputKey): GetTransactionResult;
	(key: InputKey, settings?: ModelGetSettings): GetTransactionResult;
	(key: InputKey, settings: ModelGetSettings & {return: "item"}): GetTransactionResult;
	(key: InputKey, settings: ModelGetSettings & {return: "request"}): GetTransactionResult;
}
export interface CreateTransaction {
	(item: ObjectType): CreateTransactionResult;
	(item: ObjectType, settings: ItemSaveSettings & {return: "request"}): CreateTransactionResult;
	(item: ObjectType, settings: ItemSaveSettings & {return: "item"}): CreateTransactionResult;
	(item: ObjectType, settings?: ItemSaveSettings): CreateTransactionResult;
}
export interface DeleteTransaction {
	(key: InputKey): DeleteTransactionResult;
	(key: InputKey, settings: ModelDeleteSettings & {return: "request"}): DeleteTransactionResult;
	(key: InputKey, settings: ModelDeleteSettings & {return: null}): DeleteTransactionResult;
	(key: InputKey, settings?: ModelDeleteSettings): DeleteTransactionResult;
}
export interface UpdateTransaction {
	(obj: ObjectType): CreateTransactionResult;
	(keyObj: ObjectType, updateObj: ObjectType): UpdateTransactionResult;
	(keyObj: ObjectType, updateObj: ObjectType, settings: ModelUpdateSettings & {"return": "item"}): UpdateTransactionResult;
	(keyObj: ObjectType, updateObj: ObjectType, settings: ModelUpdateSettings & {"return": "request"}): UpdateTransactionResult;
	(keyObj: ObjectType, updateObj?: ObjectType, settings?: ModelUpdateSettings): UpdateTransactionResult;
}
export interface ConditionTransaction {
	(key: InputKey, condition: Condition): ConditionTransactionResult;
}

type TransactionType = {
	get: GetTransaction;
	create: CreateTransaction;
	delete: DeleteTransaction;
	update: UpdateTransaction;
	condition: ConditionTransaction;
};

interface ModelGetSettings {
	return?: "item" | "request";
	attributes?: string[];
	consistent?: boolean;
}
interface ModelDeleteSettings {
	return?: null | "request";
	condition?: Condition;
	/**
	 * Set to `ALL_OLD` to have DynamoDB return the stored item when the `condition` fails. The thrown `ConditionalCheckFailedException` then has a `conditionCheckFailureItem` property with that item, as `Model.get` would return it. DynamoDB doesn't use read capacity to return it.
	 */
	returnValuesOnConditionCheckFailure?: DynamoDB.ReturnValuesOnConditionCheckFailure;
}
interface ModelBatchPutSettings {
	return?: "response" | "request";
	retryUnprocessed?: BatchRetryUnprocessedSettings;
	concurrency?: number;
}
interface ModelUpdateSettings {
	return?: "item" | "request";
	condition?: Condition;
	returnValues?: DynamoDB.ReturnValue;
	// How nested objects passed to `$SET` are applied. `false` (default) replaces the whole attribute as a map (`SET attr = {..}`), `true` flattens the object into document paths (`SET attr.sub = :v`) so subfields that were not passed in are left untouched.
	merge?: boolean;
	/**
	 * Set to `ALL_OLD` to have DynamoDB return the stored item when the `condition` fails. The thrown `ConditionalCheckFailedException` then has a `conditionCheckFailureItem` property with that item, as `Model.get` would return it. DynamoDB doesn't use read capacity to return it.
	 */
	returnValuesOnConditionCheckFailure?: DynamoDB.ReturnValuesOnConditionCheckFailure;
}
interface ModelBatchGetItemsResponse<T> extends ItemArray<T> {
	unprocessedKeys: ObjectType[];
}
interface ModelBatchGetSettings {
	return?: "items" | "request";
	attributes?: string[];
	consistent?: boolean;
	retryUnprocessed?: BatchRetryUnprocessedSettings;
	concurrency?: number;
}
interface ModelBatchDeleteSettings {
	return?: "response" | "request";
	retryUnprocessed?: BatchRetryUnprocessedSettings;
	concurrency?: number;
}
export interface ModelIndexes {
	TableIndex?: TableIndex;
	GlobalSecondaryIndexes?: IndexItem[];
	LocalSecondaryIndexes?: IndexItem[];
}

export interface ModelTableOptions extends TableOptionsOptional {
	tableName?: string;
}

interface ModelInternalProperties {
	name: string;
	options: TableOptionsOptional;
	getIndexes: () => Promise<{GlobalSecondaryIndexes?: IndexItem[]; LocalSecondaryIndexes?: IndexItem[]; TableIndex?: any}>;
	convertKeyToObject: (key: InputKey, settings?: {schemaModifiers?: boolean}) => Promise<KeyObject>;
	checkKeyAttributeValues: (values: {[attribute: string]: DynamoDB.AttributeValue}, settings: {requireTableKey: boolean}) => Promise<void>;
	schemaCorrectnessScores: (object: ObjectType) => number[];
	schemaForObject: (object: ObjectType) => Schema;
	dynamoPropertyForAttribute: (attribute: string) => Promise<string>;
	getCreateTableAttributeParams: () => Promise<Pick<DynamoDB.CreateTableInput, "AttributeDefinitions" | "KeySchema" | "GlobalSecondaryIndexes" | "LocalSecondaryIndexes">>;
	getHashKey: () => string;
	getRangeKey: () => string | undefined;
	table: () => Table;
	tableName: string;

	schemas: Schema[];
	/**
	 * This should never be called directly. Use `table()` instead.
	 */
	_table?: Table;
}

// Model represents a single entity (ex. User, Movie, Video, Order)
export class Model<T extends ItemCarrier = AnyItem> extends InternalPropertiesClass<ModelInternalProperties> {
	/**
	 * This method is the basic entry point for creating a model in Dynamoose. When you call this method a new model is created, and it returns an item initializer that you can use to create instances of the given model.
	 *
	 * The `name` parameter is a string representing the model name.
	 *
	 * The `schema` parameter can either be an object OR a [Schema](Schema.md) instance. If you pass in an object for the `schema` parameter it will create a Schema instance for you automatically.
	 *
	 * The `options` parameter is the same as the options that are passed to the [Table](Table.md) constructor except it takes additional argument `tableName`:
	 *
	 * | Name | Description | Type | Default |
	 * |------|-------------|------|---------|
	 * | tableName | Optional table name to overwrite the default one that is equals to a model name. It respects both `prefix` and `suffix` provided locally or globally. The main goal of this option is to store multiple models within single table to conform the DynamoDB's single table design approach. | String | undefined |
	 *
	 * ```js
	 * const dynamoose = require("dynamoose");
	 *
	 * const Cat = dynamoose.model("Cat", {"name": String});
	 *
	 * const Cat = dynamoose.model("Cat", new dynamoose.Schema({"name": String}));
	 * ```
	 *
	 * An optional TypeScript class which extends `Item` can be provided right before the function bracket. This provides type checking when using operations like `Model.create()`.
	 *
	 * ```ts
	 * import * as dynamoose from "dynamoose";
	 * import {Item} from "dynamoose/dist/Item";
	 *
	 * // Strongly typed model
	 * class Cat extends Item {
	 * 	id: number;
	 * 	name: string;
	 * }
	 * const CatModel = dynamoose.model<Cat>("Cat", {"id": Number, "name": String});
	 *
	 * // Will raise type checking error as random is not a valid field.
	 * CatModel.create({"id": 1, "random": "string"});
	 *
	 * // Will return the correct type of Cat
	 * const cat = await CatModel.get(1);
	 * ```
	 *
	 * You can also pass in an array of Schema instances or schema objects into the `schema` parameter. This is useful for cases of single table design where you want one model to have multiple options for a schema. Behind the scenes Dynamoose will automatically pick the closest schema to match to your item, and use that schema for all operations pertaining to that item. If no matching schema can be found, it will default to the first schema in the array. An attribute named by its `alias` (or `aliases` or `map` name) counts as that attribute when matching.
	 *
	 * :::note
	 * If you use multiple schemas in one model, the hash & range keys must match for all schemas.
	 * :::
	 *
	 * ```js
	 * const Cat = dynamoose.model("Cat", [
	 * 	new dynamoose.Schema({"id": String, "name": String}),
	 * 	{"id": String, "age": Number}
	 * ]);
	 * ```
	 *
	 * If you don't pass the `schema` parameter it is required that you have an existing model already registered with that name. This will use the existing model already registered.
	 *
	 * ```js
	 * const Cat = dynamoose.model("Cat"); // Will reference existing model, or if no model exists already with name `Cat` it will throw an error.
	 * ```
	 *
	 * If you choose to pass the model into a [`Table`](Table.md) constructor, you must ensure that you don't use the model for any DynamoDB requests before initializing the table.
	 * @param name The name of the model.
	 * @param schema The schema for the model.
	 * @param options The options for the model. This is the same type as `Table` options.
	 * @param _ModelStore INTERNAL PARAMETER
	 */
	constructor (name: string, schema: Schema | SchemaDefinition | (Schema | SchemaDefinition)[], options: ModelTableOptions, _ModelStore: typeof ModelStore) {
		super();

		// Methods
		this.setInternalProperties(internalProperties, {
			name,
			options,
			"getIndexes": async (): Promise<{GlobalSecondaryIndexes?: IndexItem[]; LocalSecondaryIndexes?: IndexItem[]; TableIndex?: any}> => {
				return (await Promise.all(this.getInternalProperties(internalProperties).schemas.map((schema) => schema.getIndexes(this)))).reduce((result, indexes) => {
					Object.entries(indexes).forEach(([key, value]) => {
						if (key === "TableIndex") {
							result[key] = value as TableIndex;
						} else {
							result[key] = result[key] ? utils.unique_array_elements([...result[key], ...(value as IndexItem[])]) : value;
						}
					});

					return result;
				}, {});
			},
			// `schemaModifiers: false` leaves out the schema's own `set`, for `Model.update`, which calls it with the key and the attributes it sets.
			"convertKeyToObject": async (key: InputKey, settings: {schemaModifiers?: boolean} = {}): Promise<KeyObject> => {
				let keyObject: KeyObject;
				const hashKey = this.getInternalProperties(internalProperties).getHashKey();
				// `customTypesDynamo` converts custom key types (such as `Date`) to the value DynamoDB stores, as saving an item does.
				const objectFromSchemaSettings: ItemObjectFromSchemaSettings = {"type": "toDynamo", "modifiers": ["set"], "typeCheck": false, "mapAttributes": true, "customTypesDynamo": true, "schemaModifiers": settings.schemaModifiers !== false};
				// A `Date` or binary value is the hash key value itself, not an object of key attributes. So is `null`, which the check below rejects.
				if (key !== null && typeof key === "object" && !(key instanceof Date) && !(key instanceof Uint8Array)) {
					// If we passed aliased attribute names, we need to get them back to the key names
					const mappedKey = await this.Item.objectFromSchema(key, this, objectFromSchemaSettings);
					const rangeKey = this.getInternalProperties(internalProperties).getRangeKey();
					keyObject = {
						[hashKey]: mappedKey[hashKey]
					};
					// A `null` range key is kept, so the check below reports it as `null`.
					if (rangeKey && typeof mappedKey[rangeKey] !== "undefined") {
						keyObject[rangeKey] = mappedKey[rangeKey];
					}
				} else {
					// Only the hash key is kept, as for a key object: the schema's `set` can add attributes, and DynamoDB rejects a key with any other attribute.
					const convertedKey = await this.Item.objectFromSchema({
						[hashKey]: key
					}, this, objectFromSchemaSettings);
					keyObject = {
						[hashKey]: convertedKey[hashKey]
					};
				}
				// DynamoDB rejects a key without a value for each key attribute, or with an empty string or binary value, so the request fails here, before it's sent.
				[hashKey, this.getInternalProperties(internalProperties).getRangeKey()].filter(Boolean).forEach((attribute) => {
					const value = keyObject[attribute];
					checkTableKeyValue(attribute, value === undefined ? undefined : this.Item.objectToDynamo(value, {"type": "value"}));
				});
				return keyObject;
			},
			// DynamoDB rejects a write that sets a key attribute, of the table or of an index (each attribute of a multi-attribute key too), to NULL or an empty string or binary value, and a put without the table's key attributes. So the write fails here, before it's sent. An index key attribute can be left out, which leaves the item out of the index.
			"checkKeyAttributeValues": async (values: {[attribute: string]: DynamoDB.AttributeValue}, settings: {requireTableKey: boolean}): Promise<void> => {
				// The table's indexes, which combine those of every model of the table, so an index another model declares is checked too.
				const {TableIndex, GlobalSecondaryIndexes = [], LocalSecondaryIndexes = []} = await this.getInternalProperties(internalProperties).table().getInternalProperties(internalProperties).getIndexes();
				TableIndex.KeySchema.forEach(({AttributeName}) => {
					if (settings.requireTableKey || values[AttributeName] !== undefined) {
						checkTableKeyValue(AttributeName, values[AttributeName]);
					}
				});
				[...GlobalSecondaryIndexes, ...LocalSecondaryIndexes].forEach(({IndexName, KeySchema}) => KeySchema.forEach(({AttributeName}) => {
					const problem = values[AttributeName] === undefined ? undefined : utils.dynamoose.emptyKeyValueProblem(values[AttributeName]);
					if (problem) {
						throw new CustomError.InvalidParameter(`"${AttributeName}", a key attribute of the index "${IndexName}", ${problem}. DynamoDB doesn't allow NULL or an empty string or binary value for a key attribute of an index. Leave the attribute out to leave the item out of the index.`);
					}
				}));
			},
			"schemaCorrectnessScores": (object: ObjectType): number[] => {
				// An attribute can be named by its alias (`alias`, `aliases` or `map`), so each schema scores the object with its own aliases renamed to its attributes.
				const withAttributeNames = (schema: Schema): ObjectType => {
					const aliases = schema.getInternalProperties(internalProperties).getMapSettingObject();
					return Object.entries(object).reduce((result: ObjectType, [key, value]) => {
						result[Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : key] = value;
						return result;
					}, {});
				};
				const schemaCorrectnessScores: number[] = this.getInternalProperties(internalProperties).schemas.map((schema) => {
					const typePaths = schema.getTypePaths(withAttributeNames(schema), {"type": "toDynamo", "includeAllProperties": true});
					const multipleTypeKeys: string[] = Object.keys(typePaths).filter((key) => typeof typePaths[key] === "number");
					multipleTypeKeys.forEach((key) => {
						// TODO: Ideally at some point we'd move this code into the `schema.getTypePaths` method, but that breaks some other things, so holding off on that for now.
						typePaths[key] = {
							"index": typePaths[key],
							"matchCorrectness": 1,
							"entryCorrectness": [1]
						};
					});
					return typePaths;
				}).map((obj) => Object.values(obj).map((obj) => (obj as any)?.matchCorrectness || 0)).map((array) => Math.min(...array));

				return schemaCorrectnessScores;
			},
			// This function returns the best matched schema for the given object input
			"schemaForObject": (object: ObjectType): Schema => {
				const schemas = this.getInternalProperties(internalProperties).schemas;

				if (schemas.length === 1) {
					return schemas[0];
				}

				const schemaCorrectnessScores = this.getInternalProperties(internalProperties).schemaCorrectnessScores(object);
				const highestSchemaCorrectnessScoreIndex: number = schemaCorrectnessScores.indexOf(Math.max(...schemaCorrectnessScores));

				return schemas[highestSchemaCorrectnessScoreIndex];
			},
			// This function returns the DynamoDB property name for a given attribute (alias or property name). For example if you have a `pk` with an alias of `userID` and pass in `userID` it will return `pk`. If you pass in `pk` it will return `pk`.
			"dynamoPropertyForAttribute": async (attribute: string): Promise<string> => {
				// Only the name is mapped. `set` functions aren't run: `true` stands in for the value, and a schema's `set` can add attributes, either of which gave the wrong name or threw (`value.toLowerCase is not a function`).
				const obj = await Item.objectFromSchema({[attribute]: true}, this, {"type": "toDynamo", "typeCheck": false, "mapAttributes": true});
				return Object.keys(obj)[0];
			},
			"getCreateTableAttributeParams": async (): Promise<Pick<DynamoDB.CreateTableInput, "AttributeDefinitions" | "KeySchema" | "GlobalSecondaryIndexes" | "LocalSecondaryIndexes">> => {
				const schemas = this.getInternalProperties(internalProperties).schemas as Schema[];
				const createTableAttributeParams = await Promise.all(schemas.map((schema) => schema.getCreateTableAttributeParams(this)));

				return utils.merge_objects.main({
					"combineMethod": utils.merge_objects.MergeObjectsCombineMethod.ArrayMerge,
					"arrayItemsMerger": utils.merge_objects.schemaAttributesMerger
				})(...createTableAttributeParams);
			},
			"getHashKey": (): string => {
				return this.getInternalProperties(internalProperties).schemas[0].hashKey;
			},
			"getRangeKey": (): string | undefined => {
				return this.getInternalProperties(internalProperties).schemas[0].rangeKey;
			},
			"table": (): Table => {
				const table = this.getInternalProperties(internalProperties)._table;
				if (!table) {
					const modelObject = returnModel(this);
					const createdTable = new Table(defaultInstance(), this.getInternalProperties(internalProperties).tableName, [modelObject], this.getInternalProperties(internalProperties).options);
					this.getInternalProperties(internalProperties)._table = createdTable;
					return createdTable;
				}

				return table;
			},
			"tableName": options?.tableName || name,
			"schemas": []
		});

		let realSchemas: Schema[];
		if (!schema || Array.isArray(schema) && schema.length === 0) {
			throw new CustomError.MissingSchemaError(`Schema hasn't been registered for model "${name}".\nUse "dynamoose.model(name, schema)"`);
		} else if (!(schema instanceof Schema)) {
			if (Array.isArray(schema)) {
				realSchemas = schema.map((schema: Schema | SchemaDefinition): Schema => schema instanceof Schema ? schema : new Schema(schema));
			} else {
				realSchemas = [new Schema(schema)];
			}
		} else {
			realSchemas = [schema];
		}
		if (!utils.all_elements_match(realSchemas.map((schema) => schema.hashKey))) {
			throw new CustomError.InvalidParameter("hashKey's for all schema's must match.");
		}
		if (!utils.all_elements_match(realSchemas.map((schema) => schema.rangeKey).filter((key) => Boolean(key)))) {
			throw new CustomError.InvalidParameter("rangeKey's for all schema's must match.");
		}

		this.setInternalProperties(internalProperties, {
			...this.getInternalProperties(internalProperties),
			"schemas": realSchemas
		});

		const self: Model<ItemCarrier> = this;
		class Item extends ItemCarrier {
			static Model: Model<ItemCarrier>;
			constructor (object: AttributeMap | ObjectType = {}, settings: ItemSettings = {}) {
				// An item DynamoDB returned is converted into new objects, so only an object passed in is copied.
				super(self, settings[returnedByDynamo] ? object : utils.deep_copy(object), settings);
			}
		}
		Item.Model = self;
		this.Item = Item;

		this.serializer = new Serializer();

		(this.Item as any).transaction = [
			// `function` Default: `this[key]`
			// `settingsIndex` Default: 1
			// `dynamoKey` Default: utils.capitalize_first_letter(key)
			{"key": "get"},
			{"key": "create", "dynamoKey": "Put"},
			{"key": "delete"},
			{"key": "update", "settingsIndex": 2, "modifier": (response: DynamoDB.UpdateItemInput): DynamoDB.UpdateItemInput => {
				delete response.ReturnValues;
				return response;
			}},
			{"key": "condition", "settingsIndex": -1, "dynamoKey": "ConditionCheck", "function": async (key: string, condition: Condition): Promise<DynamoDB.ConditionCheck> => ({
				"Key": this.Item.objectToDynamo(await this.getInternalProperties(internalProperties).convertKeyToObject(key)),
				"TableName": this.getInternalProperties(internalProperties).table().getInternalProperties(internalProperties).name,
				...condition ? await condition.getInternalProperties(internalProperties).requestObject(this) : {}
			} as any)}
		].reduce((accumulator: ObjectType, currentValue) => {
			const {key, modifier} = currentValue;
			const dynamoKey = currentValue.dynamoKey || utils.capitalize_first_letter(key);
			const settingsIndex = currentValue.settingsIndex || 1;
			const func = currentValue.function || this[key].bind(this);

			accumulator[key] = async (...args): Promise<DynamoDB.TransactWriteItem> => {
				if (typeof args[args.length - 1] === "function") {
					console.warn("Dynamoose Warning: Passing callback function into transaction method not allowed. Removing callback function from list of arguments."); // eslint-disable-line no-console
					args.pop();
				}

				if (settingsIndex >= 0) {
					args[settingsIndex] = utils.merge_objects({"return": "request"}, args[settingsIndex] || {});
				}
				let result = await func(...args);
				if (modifier) {
					result = modifier(result);
				}
				const request = {[dynamoKey]: result};
				// Not enumerable, so the request sent to DynamoDB is unchanged.
				Object.defineProperty(request, Internal.General.transactionModel, {"value": this});
				return request;
			};

			return accumulator;
		}, {});

		_ModelStore(this);

		// This code attaches `this` model to an existing table instance created by other model with the same tableName.
		const modelsOfTable = _ModelStore.forTableName(this.getInternalProperties(internalProperties).tableName);
		const otherModelWithTable = modelsOfTable.find((model) => model !== this && model.table());
		const table = otherModelWithTable?.table();

		if (table) {
			table.setInternalProperties(internalProperties, {
				...table.getInternalProperties(internalProperties),
				"models": modelsOfTable.map(returnModel)
			});

			this.getInternalProperties(internalProperties)._table = table;

			// The `Table` constructor injects the TTL attribute into the schemas it was built with. A model
			// that attaches to an ALREADY-constructed table never runs through that path, so without this its
			// schema would drop the attribute on every write while DynamoDB still reports TTL as enabled.
			const expires = table.getInternalProperties(internalProperties).options.expires as TableExpiresSettings | undefined;
			if (expires) {
				applyExpiresToSchemas(this.getInternalProperties(internalProperties).schemas, expires);
			}
		}
	}

	/**
	 * This property is a string that represents the model name.
	 *
	 * This property is unable to be set.
	 *
	 * ```js
	 * const User = dynamoose.model("User", {"id": String});
	 *
	 * console.log(User.name); // User
	 * ```
	 * @readonly
	 */
	get name (): string {
		return this.getInternalProperties(internalProperties).name;
	}

	/**
	 * This function will return the [`Table`](Table.md) instance for the model.
	 *
	 * If a Table instance hasn't been created yet for this model, it will be created when calling this function.
	 *
	 * ```js
	 * const User = dynamoose.model("User", {"id": String});
	 *
	 * console.log(User.table().hashKey); // id
	 * ```
	 */
	table (): Table {
		return this.getInternalProperties(internalProperties).table();
	}

	/**
	 * This function converts an item in DynamoDB's format, such as the `NewImage` or `OldImage` of a DynamoDB Stream record or an `Item` from an AWS SDK call, into an item of this model. The item looks the same as `Model.get` would return it: custom types such as `Date` are converted by their `storage` setting, `get` functions and `map` names are applied, and Sets are Sets.
	 *
	 * Unlike `Model.get`, it returns the item even if its `expires` time has passed, because the image is what was stored. It returns `undefined` for `undefined` (for example the `NewImage` of a `REMOVE` record). A binary value can be bytes, as the AWS SDK returns it, or a base64 string, as a Lambda event has it.
	 *
	 * ```js
	 * export const handler = async (event) => {
	 * 	for (const record of event.Records) {
	 * 		const user = await User.itemFromDynamo(record.dynamodb.NewImage);
	 * 		console.log(user?.createdAt); // A Date, not epoch milliseconds
	 * 	}
	 * };
	 * ```
	 * @param attributes An item in DynamoDB's attribute value format, such as `{"id": {"N": "1"}}`.
	 * @returns Promise<Item | undefined>
	 */
	async itemFromDynamo (attributes: AttributeMap | {[key: string]: StreamAttributeValue} | undefined): Promise<T | undefined> {
		if (attributes === undefined || attributes === null) {
			return undefined;
		}
		const isDynamoItem = typeof attributes === "object" && Object.values(attributes).every((value) => this.Item.isDynamoValue(value));
		if (!isDynamoItem) {
			throw new CustomError.InvalidParameter("itemFromDynamo takes an item in DynamoDB's format, such as {\"id\": {\"N\": \"1\"}}.");
		}
		const item = utils.deep_copy(attributes);
		Object.keys(item).forEach((key) => {
			item[key] = binaryFromBase64(item[key]);
		});
		return new this.Item(item as any, {"type": "fromDynamo"}).conformToSchema({"customTypesDynamo": true, "checkExpiredItem": false, "saveUnknown": true, "modifiers": ["get"], "type": "fromDynamo", "mapAttributes": true}) as Promise<T>;
	}

	// originalName: string; // Name without prefixes
	// options: ModelOptions;
	// schemas: Schema[];
	serializer: Serializer;
	// private ready: boolean;
	// alreadyCreated: boolean;
	// private pendingTasks: ((value?: void | PromiseLike<void>) => void)[];
	// latestTableDetails: DynamoDB.DescribeTableOutput;
	// pendingTaskPromise: () => Promise<void>;
	Item: typeof ItemCarrier;
	scan: (object?: ConditionInitializer) => Scan<T>;
	query: (object?: ConditionInitializer) => Query<T>;
	methods: { item: { set: (name: string, fn: FunctionType) => void; delete: (name: string) => void }; set: (name: string, fn: FunctionType) => void; delete: (name: string) => void };
	transaction: TransactionType;

	// Batch Get
	batchGet (keys: InputKey[]): Promise<ModelBatchGetItemsResponse<T>>;
	batchGet (keys: InputKey[], callback: CallbackType<ModelBatchGetItemsResponse<T>, any>): void;
	batchGet (keys: InputKey[], settings: ModelBatchGetSettings & {"return": "request"}): Promise<DynamoDB.BatchGetItemInput>;
	batchGet (keys: InputKey[], settings: ModelBatchGetSettings & {"return": "request"}, callback: CallbackType<DynamoDB.BatchGetItemInput, any>): void;
	batchGet (keys: InputKey[], settings: ModelBatchGetSettings): Promise<ModelBatchGetItemsResponse<T>>;
	batchGet (keys: InputKey[], settings: ModelBatchGetSettings, callback: CallbackType<ModelBatchGetItemsResponse<T>, any>): void;
	batchGet (keys: InputKey[], settings: ModelBatchGetSettings & {"return": "items"}): Promise<ModelBatchGetItemsResponse<T>>;
	batchGet (keys: InputKey[], settings: ModelBatchGetSettings & {"return": "items"}, callback: CallbackType<ModelBatchGetItemsResponse<T>, any>): void;
	batchGet (keys: InputKey[], settings?: ModelBatchGetSettings | CallbackType<ModelBatchGetItemsResponse<T>, any> | CallbackType<DynamoDB.BatchGetItemInput, any>, callback?: CallbackType<ModelBatchGetItemsResponse<T>, any> | CallbackType<DynamoDB.BatchGetItemInput, any>): void | Promise<DynamoDB.BatchGetItemInput> | Promise<ModelBatchGetItemsResponse<T>> {
		if (typeof settings === "function") {
			callback = settings;
			settings = {"return": "items"};
		}
		if (typeof settings === "undefined") {
			settings = {"return": "items"};
		}

		const table = this.getInternalProperties(internalProperties).table();
		const {instance} = table.getInternalProperties(internalProperties);

		const keyObjects = keys.map(async (key) => this.getInternalProperties(internalProperties).convertKeyToObject(key));
		const keyAttributes = [this.getInternalProperties(internalProperties).getHashKey(), this.getInternalProperties(internalProperties).getRangeKey()].filter(Boolean);
		// DynamoDB returns only the attributes it is asked for, and each returned item is matched to its key by the key attributes. So a key attribute that `attributes` leaves out is asked for too, and removed from the item again, as `Model.get` leaves it out.
		const requestedAttributes = (settings as ModelBatchGetSettings).attributes;
		const addedKeyAttributes = requestedAttributes ? keyAttributes.filter((attribute) => !requestedAttributes.includes(attribute)) : [];
		const withoutAddedKeyAttributes = (item: AttributeMap): AttributeMap => Object.fromEntries(Object.entries(item).filter(([attribute]) => !addedKeyAttributes.includes(attribute)));

		const itemify = (item: AttributeMap): Promise<ItemCarrier> => itemFromDynamoResponse(this, withoutAddedKeyAttributes(item)).conformToSchema({"customTypesDynamo": true, "checkExpiredItem": true, "saveUnknown": true, "modifiers": ["get"], "type": "fromDynamo", "mapAttributes": true});
		const prepareResponse = async (response: DynamoDB.BatchGetItemOutput): Promise<ModelBatchGetItemsResponse<ItemCarrier>> => {
			const responseItems = response.Responses[table.getInternalProperties(internalProperties).name];
			// `keyObjects` use the DynamoDB attribute names, which `mapAttributes` renames on the converted items, so match keys against the raw response instead.
			// A map finds each key's item in one step; a batch sent in chunks can have thousands of keys.
			const responseIndexes = new Map<string, number>();
			responseItems.forEach((item, index) => {
				const string = keyString(item, keyAttributes);
				if (!responseIndexes.has(string)) {
					responseIndexes.set(string, index);
				}
			});
			// An expired item converts to `undefined` and is left out of the result, like `Model.get`, `Model.query` and `Model.scan` do.
			const tmpResult = await Promise.all(responseItems.map((item) => itemify(item)));
			const unprocessedArray = response.UnprocessedKeys[table.getInternalProperties(internalProperties).name] ? response.UnprocessedKeys[this.getInternalProperties(internalProperties).table().getInternalProperties(internalProperties).name].Keys : [];
			const tmpResultUnprocessed = await Promise.all(unprocessedArray.map((item) => this.Item.fromDynamo(item)));
			const unprocessedIndexes = new Map<string, number>(unprocessedArray.map((item, index) => [keyString(item, keyAttributes), index]));
			const startArray: ModelBatchGetItemsResponse<ItemCarrier> = Object.assign([], {
				"unprocessedKeys": [],
				"populate": PopulateItems,
				"toJSON": utils.dynamoose.itemToJSON
			});
			return (await Promise.all(keyObjects)).reduce((result, key) => {
				const string = keyString(this.Item.objectToDynamo(key), keyAttributes);
				if (responseIndexes.has(string)) {
					const item = tmpResult[responseIndexes.get(string)];
					if (item) {
						result.push(item);
					}
				} else if (unprocessedIndexes.has(string)) {
					result.unprocessedKeys.push(tmpResultUnprocessed[unprocessedIndexes.get(string)]);
				}
				return result;
			}, startArray);
		};

		const getParams = async (settings: ModelBatchGetSettings): Promise<DynamoDB.BatchGetItemInput> => {
			const params: DynamoDB.BatchGetItemInput = {
				"RequestItems": {
					[table.getInternalProperties(internalProperties).name]: {
						"Keys": (await Promise.all(keyObjects)).map((key) => this.Item.objectToDynamo(key))
					}
				}
			};

			if (settings.consistent !== undefined && settings.consistent !== null) {
				params.RequestItems[table.getInternalProperties(internalProperties).name].ConsistentRead = settings.consistent;
			}
			if (settings.attributes) {
				params.RequestItems[table.getInternalProperties(internalProperties).name].AttributesToGet = [...settings.attributes, ...addedKeyAttributes];
			}

			return params;
		};
		if (settings.return === "request") {
			if (callback) {
				const localCallback: CallbackType<DynamoDB.BatchGetItemInput, any> = callback as CallbackType<DynamoDB.BatchGetItemInput, any>;
				getParams(settings).then((params) => localCallback(null, params), (err) => localCallback(err));
				return;
			} else {
				return (async (): Promise<DynamoDB.BatchGetItemInput> => {
					const response = await getParams(settings);
					return response;
				})();
			}
		}
		const promise = table.getInternalProperties(internalProperties).pendingTaskPromise().then(() => getParams(settings as ModelBatchGetSettings)).then((params) => batchGetItemInChunks(instance, table.getInternalProperties(internalProperties).name, params, settings as ModelBatchGetSettings, keyAttributes));

		if (callback) {
			const localCallback: CallbackType<ItemCarrier[], any> = callback as CallbackType<ItemCarrier[], any>;
			promise.then((response) => prepareResponse(response)).then((response) => localCallback(null, response), (error) => localCallback(error));
		} else {
			return (async (): Promise<ModelBatchGetItemsResponse<T>> => {
				const response = await promise;
				return prepareResponse(response) as Promise<ModelBatchGetItemsResponse<T>>;
			})();
		}
	}

	// Batch Put
	batchPut (items: ObjectType[]): Promise<{"unprocessedItems": ObjectType[]}>;
	batchPut (items: ObjectType[], callback: CallbackType<{"unprocessedItems": ObjectType[]}, any>): void;
	batchPut (items: ObjectType[], settings: ModelBatchPutSettings & {"return": "request"}): Promise<DynamoDB.BatchWriteItemInput>;
	batchPut (items: ObjectType[], settings: ModelBatchPutSettings & {"return": "request"}, callback: CallbackType<DynamoDB.BatchWriteItemInput, any>): void;
	batchPut (items: ObjectType[], settings: ModelBatchPutSettings): Promise<{"unprocessedItems": ObjectType[]}>;
	batchPut (items: ObjectType[], settings: ModelBatchPutSettings, callback: CallbackType<{"unprocessedItems": ObjectType[]}, any>): void;
	batchPut (items: ObjectType[], settings: ModelBatchPutSettings & {"return": "response"}): Promise<{"unprocessedItems": ObjectType[]}>;
	batchPut (items: ObjectType[], settings: ModelBatchPutSettings & {"return": "response"}, callback: CallbackType<{"unprocessedItems": ObjectType[]}, any>): void;
	batchPut (items: ObjectType[], settings?: ModelBatchPutSettings | CallbackType<{"unprocessedItems": ObjectType[]}, any> | CallbackType<DynamoDB.BatchWriteItemInput, any>, callback?: CallbackType<{"unprocessedItems": ObjectType[]}, any> | CallbackType<DynamoDB.BatchWriteItemInput, any>): void | Promise<DynamoDB.BatchWriteItemInput | {"unprocessedItems": ObjectType[]}> {
		if (typeof settings === "function") {
			callback = settings;
			settings = {"return": "response"};
		}
		if (typeof settings === "undefined") {
			settings = {"return": "response"};
		}

		const table = this.getInternalProperties(internalProperties).table();

		const prepareResponse = async (response: DynamoDB.BatchWriteItemOutput, params: DynamoDB.BatchWriteItemInput): Promise<{unprocessedItems: ObjectType[]}> => {
			const tableName = table.getInternalProperties(internalProperties).name;
			const unprocessedArray = response.UnprocessedItems && response.UnprocessedItems[tableName] ? response.UnprocessedItems[tableName] : [];
			// Unprocessed items are matched to the items sent by their key. The input can't be compared with them: a Date, a Set given as an array or a default key is stored in another form.
			const keyAttributes = [this.getInternalProperties(internalProperties).getHashKey(), this.getInternalProperties(internalProperties).getRangeKey()].filter(Boolean);
			const unprocessedByKey = new Map(unprocessedArray.map((request) => [keyString(request.PutRequest.Item, keyAttributes), request.PutRequest.Item]));
			const unprocessedItems = params.RequestItems[tableName].map((request) => unprocessedByKey.get(keyString(request.PutRequest.Item, keyAttributes))).filter((item) => item !== undefined);
			return {"unprocessedItems": await Promise.all(unprocessedItems.map((item) => this.Item.fromDynamo(item)))};
		};

		const paramsPromise: Promise<DynamoDB.BatchWriteItemInput> = (async (): Promise<DynamoDB.BatchWriteItemInput> => ({
			"RequestItems": {
				[table.getInternalProperties(internalProperties).name]: await Promise.all(items.map(async (item) => ({
					"PutRequest": {
						"Item": await new this.Item(item as any).toDynamo({"defaults": true, "validate": true, "required": true, "enum": true, "forceDefault": true, "saveUnknown": true, "combine": true, "customTypesDynamo": true, "updateTimestamps": true, "modifiers": ["set"], "mapAttributes": true}).then(async (dynamoItem) => {
							await this.getInternalProperties(internalProperties).checkKeyAttributeValues(dynamoItem, {"requireTableKey": true});
							return dynamoItem;
						})
					}
				})))
			}
		}))();
		if (settings.return === "request") {
			if (callback) {
				const localCallback: CallbackType<DynamoDB.BatchWriteItemInput, any> = callback as CallbackType<DynamoDB.BatchWriteItemInput, any>;
				paramsPromise.then((result) => localCallback(null, result), (error) => localCallback(error));
				return;
			} else {
				return paramsPromise;
			}
		}
		const promise = table.getInternalProperties(internalProperties).pendingTaskPromise().then(() => paramsPromise).then((params) => batchWriteItemInChunks(table.getInternalProperties(internalProperties).instance, table.getInternalProperties(internalProperties).name, params, settings as ModelBatchPutSettings, [this.getInternalProperties(internalProperties).getHashKey(), this.getInternalProperties(internalProperties).getRangeKey()].filter(Boolean)));

		if (callback) {
			const localCallback: CallbackType<{"unprocessedItems": ObjectType[]}, any> = callback as CallbackType<{"unprocessedItems": ObjectType[]}, any>;
			promise.then(async (response) => prepareResponse(response, await paramsPromise)).then((response) => localCallback(null, response), (error) => callback(error));
		} else {
			return (async (): Promise<{unprocessedItems: ObjectType[]}> => {
				const response = await promise;
				return prepareResponse(response, await paramsPromise);
			})();
		}
	}

	// Batch Delete
	batchDelete (keys: InputKey[]): Promise<{unprocessedItems: ObjectType[]}>;
	batchDelete (keys: InputKey[], callback: CallbackType<{unprocessedItems: ObjectType[]}, any>): void;
	batchDelete (keys: InputKey[], settings: ModelBatchDeleteSettings & {"return": "request"}): Promise<DynamoDB.BatchWriteItemInput>;
	batchDelete (keys: InputKey[], settings: ModelBatchDeleteSettings & {"return": "request"}, callback: CallbackType<DynamoDB.BatchWriteItemInput, any>): void;
	batchDelete (keys: InputKey[], settings: ModelBatchDeleteSettings): Promise<{unprocessedItems: ObjectType[]}>;
	batchDelete (keys: InputKey[], settings: ModelBatchDeleteSettings, callback: CallbackType<{unprocessedItems: ObjectType[]}, any>): Promise<{unprocessedItems: ObjectType[]}>;
	batchDelete (keys: InputKey[], settings: ModelBatchDeleteSettings & {"return": "response"}): Promise<{unprocessedItems: ObjectType[]}>;
	batchDelete (keys: InputKey[], settings: ModelBatchDeleteSettings & {"return": "response"}, callback: CallbackType<{unprocessedItems: ObjectType[]}, any>): Promise<{unprocessedItems: ObjectType[]}>;
	batchDelete (keys: InputKey[], settings?: ModelBatchDeleteSettings | CallbackType<{unprocessedItems: ObjectType[]}, any> | CallbackType<DynamoDB.BatchWriteItemInput, any>, callback?: CallbackType<{unprocessedItems: ObjectType[]}, any> | CallbackType<DynamoDB.BatchWriteItemInput, any>): void | Promise<DynamoDB.BatchWriteItemInput> | Promise<{unprocessedItems: ObjectType[]}> {
		if (typeof settings === "function") {
			callback = settings;
			settings = {"return": "response"};
		}
		if (typeof settings === "undefined") {
			settings = {"return": "response"};
		}

		const keyObjects: Promise<KeyObject>[] = keys.map(async (key) => this.getInternalProperties(internalProperties).convertKeyToObject(key));
		const table = this.getInternalProperties(internalProperties).table();
		const instance = table.getInternalProperties(internalProperties).instance;

		const prepareResponse = async (response: DynamoDB.BatchWriteItemOutput): Promise<{unprocessedItems: ObjectType[]}> => {
			const unprocessedArray = response.UnprocessedItems && response.UnprocessedItems[table.getInternalProperties(internalProperties).name] ? response.UnprocessedItems[this.getInternalProperties(internalProperties).table().getInternalProperties(internalProperties).name] : [];
			const tmpResultUnprocessed = await Promise.all(unprocessedArray.map((item) => this.Item.fromDynamo(item.DeleteRequest.Key)));
			return (await Promise.all(keyObjects)).reduce((result, key) => {
				// `utils.object.equals` compares binary key values by content; each response holds new `Buffer` instances.
				const item = tmpResultUnprocessed.find((item) => Object.keys(key).every((keyProperty) => utils.object.equals(item[keyProperty], key[keyProperty])));
				if (item) {
					result.unprocessedItems.push(item);
				}
				return result;
			}, {"unprocessedItems": []});
		};

		const getParams = async (): Promise<DynamoDB.BatchWriteItemInput> => ({
			"RequestItems": {
				[table.getInternalProperties(internalProperties).name]: (await Promise.all(keyObjects)).map((key) => ({
					"DeleteRequest": {
						"Key": this.Item.objectToDynamo(key)
					}
				}))
			}
		});
		if (settings.return === "request") {
			if (callback) {
				const localCallback: CallbackType<DynamoDB.BatchWriteItemInput, any> = callback as CallbackType<DynamoDB.BatchWriteItemInput, any>;
				getParams().then((result) => localCallback(null, result), (error) => callback(error));
				return;
			} else {
				return (async (): Promise<DynamoDB.BatchWriteItemInput> => {
					const response = await getParams();
					return response;
				})();
			}
		}
		const promise = table.getInternalProperties(internalProperties).pendingTaskPromise().then(() => getParams()).then((params) => batchWriteItemInChunks(instance, table.getInternalProperties(internalProperties).name, params, settings as ModelBatchDeleteSettings, [this.getInternalProperties(internalProperties).getHashKey(), this.getInternalProperties(internalProperties).getRangeKey()].filter(Boolean)));

		if (callback) {
			const localCallback: CallbackType<{"unprocessedItems": ObjectType[]}, any> = callback as CallbackType<{"unprocessedItems": ObjectType[]}, any>;
			promise.then((response) => prepareResponse(response)).then((response) => localCallback(null, response), (error) => localCallback(error));
		} else {
			return (async (): Promise<{unprocessedItems: ObjectType[]}> => {
				const response = await promise;
				return prepareResponse(response);
			})();
		}
	}

	// Update
	update (obj: UpdatePartial<T>): Promise<T>;
	update (obj: UpdatePartial<T>, callback: CallbackType<T, any>): void;
	update (keyObj: InputKey, updateObj: UpdatePartial<T>): Promise<T>;
	update (keyObj: InputKey, updateObj: UpdatePartial<T>, callback: CallbackType<T, any>): void;
	update (keyObj: InputKey, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings & {"return": "request"}): Promise<DynamoDB.UpdateItemInput>;
	update (keyObj: InputKey, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings & {"return": "request"}, callback: CallbackType<DynamoDB.UpdateItemInput, any>): void;
	update (keyObj: InputKey, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings): Promise<T>;
	update (keyObj: InputKey, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings, callback: CallbackType<T, any>): void;
	update (keyObj: InputKey, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings & {"return": "document"}): Promise<T>;
	update (keyObj: InputKey, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings & {"return": "document"}, callback: CallbackType<T, any>): void;
	update (keyObj: ObjectType, updateObj: UpdatePartial<T>): Promise<T>;
	update (keyObj: ObjectType, updateObj: UpdatePartial<T>, callback: CallbackType<T, any>): void;
	update (keyObj: ObjectType, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings & {"return": "request"}): Promise<DynamoDB.UpdateItemInput>;
	update (keyObj: ObjectType, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings & {"return": "request"}, callback: CallbackType<DynamoDB.UpdateItemInput, any>): void;
	update (keyObj: ObjectType, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings): Promise<T>;
	update (keyObj: ObjectType, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings, callback: CallbackType<T, any>): void;
	update (keyObj: ObjectType, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings & {"return": "item"}): Promise<T>;
	update (keyObj: ObjectType, updateObj: UpdatePartial<T>, settings: ModelUpdateSettings & {"return": "item"}, callback: CallbackType<T, any>): void;
	update (keyObj: InputKey | ObjectType, updateObj?: UpdatePartial<T> | CallbackType<T, any> | CallbackType<DynamoDB.UpdateItemInput, any>, settings?: ModelUpdateSettings | CallbackType<T, any> | CallbackType<DynamoDB.UpdateItemInput, any>, callback?: CallbackType<T, any> | CallbackType<DynamoDB.UpdateItemInput, any>): void | Promise<T> | Promise<DynamoDB.UpdateItemInput> {
		if (typeof updateObj === "function") {
			callback = updateObj as CallbackType<ItemCarrier | DynamoDB.UpdateItemInput, any>; // TODO: fix this, for some reason `updateObj` has a type of Function which is forcing us to type cast it
			updateObj = null;
			settings = {"return": "item"};
		}
		if (typeof settings === "function") {
			callback = settings;
			settings = {"return": "item"};
		}
		if (typeof settings === "undefined") {
			settings = {"return": "item"};
		}

		const table = this.getInternalProperties(internalProperties).table();
		const {instance} = table.getInternalProperties(internalProperties);
		let index = 0;
		// `merge: true` opts IN to flattening a nested object into document paths (`SET attr.sub = :v`), which updates the given subfields and leaves the rest of the map alone. By default the whole attribute is replaced as a map (`SET attr = {..}`).
		const mergeEnabled = typeof settings === "object" && (settings as ModelUpdateSettings).merge === true;
		// The key is converted once, so the schema's `set` (which converting a key runs) is called once for it.
		let keyObjectPromise: Promise<KeyObject>;
		const getKeyObject = (): Promise<KeyObject> => {
			if (!keyObjectPromise) {
				keyObjectPromise = this.getInternalProperties(internalProperties).convertKeyToObject(keyObj);
			}
			return keyObjectPromise;
		};

		// The attribute path (such as `data.tags`) of each value placeholder merge mode writes, so the value's type is looked up by its path and not by its last name, which can belong to a top-level attribute.
		const mergeValuePaths: {[valueKey: string]: string} = {};
		// The paths of the values merge mode writes as a whole (anything but a map with properties, or a property it removes), such as `data.people`. Required properties inside them are still checked, while the ones a merged map leaves out are not.
		const replacedPaths = (path: string, obj: ObjectType): string[] => Object.entries(obj).flatMap(([key, val]) => {
			if (val === undefined || val === type.UNDEFINED) {
				return [];
			}
			return utils.is_plain_object(val) && Object.keys(val).length > 0 ? replacedPaths(`${path}.${key}`, val) : [`${path}.${key}`];
		});

		const flattenForMerge = (
			parentPathParts: string[],
			attributePath: string,
			obj: ObjectType,
			acc: {ExpressionAttributeNames: ObjectType; ExpressionAttributeValues: ObjectType; UpdateExpression: ObjectType},
			setOperator: string
		): void => {
			for (const key of Object.keys(obj)) {
				const val = obj[key];
				const nameKey = `#a${index}`;
				acc.ExpressionAttributeNames[nameKey] = key;
				const pathParts = [...parentPathParts, nameKey];

				if (utils.is_plain_object(val) && Object.keys(val).length > 0) {
					index++;
					flattenForMerge(pathParts, `${attributePath}.${key}`, val, acc, setOperator);
				} else if (val === undefined || val === type.UNDEFINED) {
					// A property set to `undefined` has no value to set, so its document path is removed, as a top level attribute is.
					acc.UpdateExpression.REMOVE.push(pathParts.join("."));
					index++;
				} else {
					const valueKey = `:v${index}`;
					acc.ExpressionAttributeValues[valueKey] = val;
					mergeValuePaths[valueKey] = `${attributePath}.${key}`;
					acc.UpdateExpression.SET.push(`${pathParts.join(".")}${setOperator}${valueKey}`);
					index++;
				}
			}
		};

		const getUpdateExpressionObject: () => Promise<any> = async () => {
			const updateTypes = [
				{"name": "$SET", "operator": " = ", "objectFromSchemaSettings": {"validate": true, "schemaValidate": false, "schemaModifiers": false, "enum": true, "forceDefault": true, "required": "nested", "modifiers": ["set"]}},
				{"name": "$ADD", "objectFromSchemaSettings": {"forceDefault": true}},
				{"name": "$REMOVE", "attributeOnly": true, "objectFromSchemaSettings": {"required": true, "defaults": true}},
				{"name": "$DELETE", "objectFromSchemaSettings": {"defaults": true}}
			].reverse();

			const isKeyAndUpdate = !updateObj;
			if (isKeyAndUpdate) {
				updateObj = utils.deep_copy(keyObj) as DeepPartial<T>;
			}
			const schema = schemaForUpdate(this.getInternalProperties(internalProperties).schemas, updateObj, this.getInternalProperties(internalProperties).schemaCorrectnessScores);
			updateObj = attributeNamesForAliases(schema, updateObj) as DeepPartial<T>;
			// The key and the update in one object: the key attributes, which can be named by an alias, are the key, not part of the update.
			if (isKeyAndUpdate) {
				Object.keys(await getKeyObject()).forEach((key) => delete updateObj[key]);
			}

			// The `createdAt` names set with `if_not_exists`. DynamoDB keeps the stored value, so a combine attribute can't be built from the value sent.
			const ifNotExistsNames: string[] = [];
			const updateTypeNames = updateTypes.map((a) => a.name);
			const setUpdateType = updateTypes.find((a) => a.name === "$SET");
			const attributeType = (attribute: string, value: any): string | string[] => {
				try {
					return schema.getAttributeType(attribute, value, {"unknownAttributeAllowed": true});
				} catch (e) {} // eslint-disable-line no-empty
			};
			// With `merge: true`, a nested object of a nested schema is written as the paths of its properties.
			const isMergedObject = (attribute: string, value: any, dynamoType: string | string[]): boolean => mergeEnabled && dynamoType === "M" && value !== null && typeof value === "object" && schema.attributes().some((a) => a.startsWith(`${attribute}.`));
			// Each value the update sets (`$SET` or a plain value) is converted on its own as it is written, running its attribute's `set`. The schema's `set` is then called once with them and the key, and the update writes what it returns.
			const convertedSet = new Map<string, any>();
			// The attributes converted as merged maps. A map given empty isn't merged: it's written as an empty map, as without merge mode.
			const mergedAttributes = new Set<string>();
			for (const key of Object.keys(updateObj)) {
				const value = updateObj[key];
				const entries = !(typeof value === "object" && updateTypeNames.includes(key)) ? [[key, value]] : key === "$SET" ? Object.entries(value) : [];
				for (const [subKey, subValue] of entries) {
					if (subValue === undefined || subValue === type.UNDEFINED) {
						continue;
					}
					const dynamoType = attributeType(subKey, subValue);
					const merged = isMergedObject(subKey, subValue, dynamoType) && Object.keys(subValue).length > 0;
					if (merged) {
						mergedAttributes.add(subKey);
					}
					const wrapInList = !merged && dynamoType === "L" && !Array.isArray(subValue);
					// Converted with the schema the update follows, so its `enum`, `validate` and `set` settings apply rather than those of whichever schema matches the attribute alone.
					const requiredPaths = merged ? replacedPaths(subKey, subValue) : [];
					// The required attributes at or under the paths written whole: only their values need checking.
					const requiredUnderPaths = merged ? schema.getInternalProperties(internalProperties).requiredAttributes().filter((attribute) => requiredPaths.some((path) => attribute === path || attribute.startsWith(`${path}.`))) : [];
					const objectFromSchemaSettings = merged ? {...setUpdateType.objectFromSchemaSettings, "schema": schema, "type": "toDynamo", "customTypesDynamo": true, "saveUnknown": true, "mapAttributes": true, "required": requiredUnderPaths.length > 0 ? "nested" : false, requiredPaths, "requiredAttributes": requiredUnderPaths} : {"schema": schema, "type": "toDynamo", "customTypesDynamo": true, "saveUnknown": true, "mapAttributes": true, ...setUpdateType.objectFromSchemaSettings};
					convertedSet.set(subKey, (await this.Item.objectFromSchema({[subKey]: wrapInList ? [subValue] : subValue}, this, objectFromSchemaSettings as any))[subKey]);
				}
			}
			const hasValue = ([, value]: [string, any]): boolean => value !== undefined && value !== type.UNDEFINED;
			let finalSet = convertedSet;
			const schemaSet = schema.getInternalProperties(internalProperties).settings.set;
			if (schemaSet && [...convertedSet].some(hasValue)) {
				const keyObject = await getKeyObject();
				// `set` gets the key as the update was given it. `keyObject` is that key after `set` ran on it alone, as `Model.get` makes it, so a `set` that changes the key (such as adding a prefix) would change it twice if it got `keyObject`.
				const givenKeyObject = await this.getInternalProperties(internalProperties).convertKeyToObject(keyObj, {"schemaModifiers": false});
				const result = await schemaSet({...givenKeyObject, ...Object.fromEntries([...convertedSet].filter(hasValue))});
				// An update can't move an item to another key. A key attribute `set` leaves out is left as the key has it, and one it returns must be the key the update writes.
				Object.keys(keyObject).forEach((attribute) => {
					// Compared by value, so a copy of a binary key with the same bytes is the same key.
					if (attribute in result && !utils.dynamoose.attribute_values_equal(result[attribute], keyObject[attribute])) {
						throw new CustomError.InvalidParameter(`The schema's set function changed the key attribute ${attribute} from ${JSON.stringify(keyObject[attribute])} to ${JSON.stringify(result[attribute])}, but Model.update can't change an item's key.`);
					}
				});
				// An attribute `set` leaves out isn't written, so the stored value is kept.
				finalSet = new Map([...[...convertedSet].filter((entry) => !hasValue(entry)), ...Object.entries(result).filter(([attribute]) => !(attribute in keyObject))]);
			}
			// The values the update finally sets (`$SET`, including forced defaults, timestamps and Combine values), as JS values before the DynamoDB conversion. The schema's `validate` runs on them with the key.
			const setAttributes: ObjectType = {};
			// Set when the update writes a value itself, not only `$ADD`, `$REMOVE` or `$DELETE`. Only then does the schema's `validate` run.
			let writesValue = false;
			// Attributes the schema's `set` adds are written after the others.
			const addedSetAttributes = Object.fromEntries([...finalSet].filter(([attribute]) => !convertedSet.has(attribute)));
			const addedSetKey = Symbol("addedSetAttributes");
			// The name placeholder (`#aN`) of each top-level attribute the update writes. With `merge: true` the names also hold nested property names, which can match a top-level attribute's name, so top-level attributes are looked up here.
			const topLevelNameKeys = new Map<string, string>();
			// The empty list `$ADD` starts from when the item doesn't have the list attribute yet. It is added to the values only if a list is appended to. Its value placeholder is numbered once every other value has one, so until then the expressions hold this marker.
			const emptyListMarker = "<emptyList>";
			let usesEmptyList = false;
			const updateKeys: (string | symbol)[] = [...Object.keys(updateObj), ...Object.keys(addedSetAttributes).length > 0 ? [addedSetKey] : []];
			const returnObject = await updateKeys.reduce(async (accumulatorPromise, updateKey) => {
				const accumulator = await accumulatorPromise;
				let key = updateKey === addedSetKey ? "$SET" : updateKey as string;
				let value = updateKey === addedSetKey ? addedSetAttributes : updateObj[key];

				if (!(typeof value === "object" && updateTypes.map((a) => a.name).includes(key))) {
					value = {[key]: value};
					key = "$SET";
				}

				const valueKeys = Object.keys(value);
				for (let i = 0; i < valueKeys.length; i++) {
					let subKey = valueKeys[i];
					let subValue = value[subKey];

					let updateType = updateTypes.find((a) => a.name === key);

					const expressionKey = `#a${index}`;
					subKey = Array.isArray(value) ? subValue : subKey;

					// A value the update sets was converted above, and the schema's `set` was called with it.
					const isConvertedSet = updateType.name === "$SET" && (convertedSet.has(subKey) || finalSet.has(subKey));
					if (isConvertedSet) {
						if (!finalSet.has(subKey)) {
							continue;
						}
						subValue = finalSet.get(subKey);
					}

					const dynamoType = attributeType(subKey, subValue);

					// A map converted whole (given empty) is written whole below.
					const convertedWhole = convertedSet.has(subKey) && !mergedAttributes.has(subKey);
					if (updateType.name === "$SET" && !convertedWhole && isMergedObject(subKey, subValue, dynamoType)) {
						const processed = subValue;
						// The schema can leave nothing to write, by dropping the properties it doesn't define. The update then leaves the attribute alone.
						if (Object.keys(processed).length === 0) {
							continue;
						}
						// The merged object is what the update sets for this attribute, so it is what's validated.
						setAttributes[subKey] = processed;
						writesValue = true;
						accumulator.ExpressionAttributeNames[`#a${index}`] = subKey;
						topLevelNameKeys.set(subKey, `#a${index}`);
						const removedAttributes: string[] = [];
						(function flatten (path: string, attributePath: string, obj: ObjectType): void {
							for (const [attr, val] of Object.entries(obj)) {
								accumulator.ExpressionAttributeNames[`#a${index}`] = attr;
								const k = `${path}.#a${index++}`;
								// Only plain objects map to a nested document path. Recursing into other objects (arrays, Sets, Buffers) would emit paths keyed by array indices or byte offsets.
								if (utils.is_plain_object(val) && Object.keys(val).length > 0) {
									flatten(k, `${attributePath}.${attr}`, val);
								} else if (val === undefined || val === type.UNDEFINED) {
									// A property set to `undefined` has no value to set, so its document path is removed, as a top level attribute is.
									removedAttributes.push(`${attributePath}.${attr}`);
									accumulator.UpdateExpression["REMOVE"].push(k);
								} else {
									accumulator.ExpressionAttributeValues[`:v${index}`] = val;
									mergeValuePaths[`:v${index}`] = `${attributePath}.${attr}`;
									accumulator.UpdateExpression["SET"].push(`${k} = :v${index++}`);
								}
							}
						})(`#a${index++}`, subKey, processed);
						for (const attribute of removedAttributes) {
							await schema.requiredCheck(attribute, undefined);
						}
						continue;
					}

					const attributeExists = schema.attributes().includes(subKey);
					const dynamooseUndefined = type.UNDEFINED;
					if (!updateType.attributeOnly && subValue !== dynamooseUndefined && !isConvertedSet) {
						// A single value for a list attribute is wrapped in a list (so `$ADD` appends it). `undefined` is not wrapped, so it is removed below as it is for any other attribute.
						const wrapInList = dynamoType === "L" && subValue !== undefined && !Array.isArray(subValue);
						subValue = (await this.Item.objectFromSchema({[subKey]: wrapInList ? [subValue] : subValue}, this, {"schema": schema, "type": "toDynamo", "customTypesDynamo": true, "saveUnknown": true, "mapAttributes": true, ...updateType.objectFromSchemaSettings} as any))[subKey];
					}

					if (subValue === dynamooseUndefined || subValue === undefined) {
						if (attributeExists) {
							updateType = updateTypes.find((a) => a.name === "$REMOVE");
						} else {
							continue;
						}
					}

					if (subValue !== dynamooseUndefined) {
						const defaultValue = await schema.defaultCheck(subKey, undefined, updateType.objectFromSchemaSettings);
						if (defaultValue) {
							subValue = defaultValue;
							updateType = updateTypes.find((a) => a.name === "$SET");
						}
					}

					if (updateType.objectFromSchemaSettings.required === true) {
						await schema.requiredCheck(subKey, undefined);
					}

					const shouldMerge = mergeEnabled && updateType.name === "$SET" && utils.is_plain_object(subValue) && Object.keys(subValue).length > 0;

					accumulator.ExpressionAttributeNames[expressionKey] = subKey;
					topLevelNameKeys.set(subKey, expressionKey);
					if (shouldMerge) {
						// The merged object is what the update sets for this attribute, so it is what's validated.
						setAttributes[subKey] = subValue;
						writesValue = true;
						index++;
						flattenForMerge([expressionKey], subKey, subValue, accumulator, updateType.operator);
					} else {
						let expressionValue = updateType.attributeOnly ? "" : `:v${index}`;
						if (!updateType.attributeOnly) {
							accumulator.ExpressionAttributeValues[expressionValue] = subValue;
						}

						if (dynamoType === "L" && updateType.name === "$ADD") {
							// A list append stores the old list plus the new items, so its stored value isn't known here and isn't validated.
							// `list_append` fails on an attribute the item doesn't have, so a missing list is appended to as an empty list.
							expressionValue = `list_append(if_not_exists(${expressionKey}, ${emptyListMarker}), ${expressionValue})`;
							usesEmptyList = true;
							updateType = updateTypes.find((a) => a.name === "$SET");
						} else if (updateType.name === "$SET") {
						// The final value, so a forced default that replaces the input or a removal is what's validated.
							setAttributes[subKey] = subValue;
							writesValue = true;
						}

						const operator = updateType.operator || (updateType.attributeOnly ? "" : " ");

						accumulator.UpdateExpression[updateType.name.slice(1)].push(`${expressionKey}${operator}${expressionValue}`);

						index++;
					}
				}

				return accumulator;
			}, Promise.resolve((async (): Promise<{ExpressionAttributeNames: ObjectType; ExpressionAttributeValues: ObjectType; UpdateExpression: ObjectType}> => {
				const obj = {
					"ExpressionAttributeNames": {},
					"ExpressionAttributeValues": {},
					"UpdateExpression": updateTypes.map((a) => a.name).reduce((accumulator, key) => {
						accumulator[key.slice(1)] = [];
						return accumulator;
					}, {})
				};

				// The update may create the item, so createdAt is written with `if_not_exists`: DynamoDB keeps the stored value and only sets it on a new item. A schema with `createdAtOnUpdate: false` leaves createdAt out.
				const createdAtOnUpdate = schema.getInternalProperties(internalProperties).settings.createdAtOnUpdate !== false;
				// The timestamps are those of the schema the update follows. Picked from the empty object instead, a model with several schemas would get the first schema's.
				const itemFunctionSettings: ItemObjectFromSchemaSettings = {"schema": schema, "updateTimestamps": {"updatedAt": true, "createdAt": createdAtOnUpdate}, "customTypesDynamo": true, "type": "toDynamo", "mapAttributes": true};
				const defaultObjectFromSchema = await this.Item.objectFromSchema(await this.Item.prepareForObjectFromSchema({}, this, itemFunctionSettings), this, itemFunctionSettings);
				const createdAtAttributes = schema.getInternalProperties(internalProperties).getTimestampAttributes().filter((prop) => prop.type === "createdAt").map((prop) => prop.name);
				// DynamoDB rejects an update that sets a key attribute, so a timestamp that is part of the key is left as the key has it.
				const keyAttributes = [this.getInternalProperties(internalProperties).getHashKey(), this.getInternalProperties(internalProperties).getRangeKey()];
				// A timestamp the update sets, adds to or removes itself is left to it. DynamoDB rejects an update expression that names the same attribute twice.
				const updatedAttributes = Object.keys(updateObj).flatMap((key) => {
					const value = updateObj[key];
					if (typeof value === "object" && updateTypes.map((a) => a.name).includes(key)) {
						return Array.isArray(value) ? value : Object.keys(value);
					}
					return [key];
				});
				Object.keys(defaultObjectFromSchema).filter((key) => !updatedAttributes.includes(key) && !keyAttributes.includes(key)).forEach((key) => {
					const value = defaultObjectFromSchema[key];
					const updateType = updateTypes.find((a) => a.name === "$SET");
					const expressionValue = createdAtAttributes.includes(key) ? `if_not_exists(#a${index}, :v${index})` : `:v${index}`;
					if (createdAtAttributes.includes(key)) {
						ifNotExistsNames.push(`#a${index}`);
					}

					obj.ExpressionAttributeNames[`#a${index}`] = key;
					topLevelNameKeys.set(key, `#a${index}`);
					obj.ExpressionAttributeValues[`:v${index}`] = value;
					setAttributes[key] = value;
					obj.UpdateExpression[updateType.name.slice(1)].push(`#a${index}${updateType.operator}${expressionValue}`);

					index++;
				});

				return obj;
			})()));

			schema.attributes().map((attribute) => ({attribute, "type": schema.getAttributeTypeDetails(attribute)})).filter((item: any) => {
				return Array.isArray(item.type) ? item.type.some((type) => type.name === "Combine") : item.type.name === "Combine";
			}).map((details) => {
				const {type} = details;

				if (Array.isArray(type)) {
					throw new CustomError.InvalidParameter("Combine type is not allowed to be used with multiple types.");
				}

				return details;
			}).forEach((details: any) => {
				// An update that changes none of the combined attributes leaves the combine attribute as it is. One that changes any of them, with any update type, must set or remove all of them.
				const changesCombinedAttribute = details.type.typeSettings.attributes.some((attribute: string) => topLevelNameKeys.has(attribute));
				if (!changesCombinedAttribute) {
					return;
				}

				const {invalidAttributes} = details.type.typeSettings.attributes.reduce((result, attribute) => {
					const expressionAttributeNameKey = topLevelNameKeys.get(attribute);
					const doesExist = Boolean(expressionAttributeNameKey);
					// `\b` after the placeholder, so that `#a1` doesn't match inside `#a10`.
					const isValid = doesExist && !ifNotExistsNames.includes(expressionAttributeNameKey) && new RegExp(`${expressionAttributeNameKey}\\b`, "u").test([...returnObject.UpdateExpression.SET, ...returnObject.UpdateExpression.REMOVE].join(", "));

					if (!isValid) {
						result.invalidAttributes.push(attribute);
					}

					return result;
				}, {"invalidAttributes": []});

				if (invalidAttributes.length > 0) {
					throw new CustomError.InvalidParameter(`You must update all or none of the combine attributes when running Model.update. Missing combine attributes: ${invalidAttributes.join(", ")}.`);
				} else {
					// Numbered from `index` and moves it on, so attributes added after this one (such as `forceDefault` ones) don't reuse the number, and neither does this one reuse a merged document path's value, which is numbered past its name.
					returnObject.ExpressionAttributeNames[`#a${index}`] = details.attribute;
					topLevelNameKeys.set(details.attribute, `#a${index}`);
					const combinedValue = details.type.typeSettings.attributes.map((attribute) => returnObject.ExpressionAttributeValues[topLevelNameKeys.get(attribute).replace("#a", ":v")]).filter((value) => typeof value !== "undefined" && value !== null).join(details.type.typeSettings.separator);
					returnObject.ExpressionAttributeValues[`:v${index}`] = combinedValue;
					setAttributes[details.attribute] = combinedValue;
					returnObject.UpdateExpression.SET.push(`#a${index} = :v${index}`);
					index++;
				}
			});

			// DynamoDB rejects an update that sets a key attribute of the table, so a forced default on one isn't written. The item keeps the key it has.
			const tableKeyAttributes = [this.getInternalProperties(internalProperties).getHashKey(), this.getInternalProperties(internalProperties).getRangeKey()];
			await Promise.all(schema.attributes().map(async (attribute) => {
				// A nested attribute (e.g. "config.timeout") gets its forced default from objectFromSchema when the update writes its parent. Written here, its dotted path would become the name of a new top-level attribute.
				if (attribute.includes(".")) {
					return;
				}
				const defaultValue = await schema.defaultCheck(attribute, undefined, {"forceDefault": true});
				if (defaultValue && !tableKeyAttributes.includes(attribute) && !topLevelNameKeys.has(attribute)) {
					const updateType = updateTypes.find((a) => a.name === "$SET");

					returnObject.ExpressionAttributeNames[`#a${index}`] = attribute;
					topLevelNameKeys.set(attribute, `#a${index}`);
					returnObject.ExpressionAttributeValues[`:v${index}`] = defaultValue;
					setAttributes[attribute] = defaultValue;
					returnObject.UpdateExpression[updateType.name.slice(1)].push(`#a${index}${updateType.operator}:v${index}`);

					index++;
				}
			}));

			// The schema's `validate` can't see the stored item, so it runs once, on the key and the values the update sets, after they're final (forced defaults, timestamps and Combine values included). `$ADD`, `$REMOVE` and `$DELETE` and list appends aren't validated, as they set no value that is known here.
			if (writesValue) {
				const schemaValidator = schema.getInternalProperties(internalProperties).settings.validate;
				if (schemaValidator) {
					const item = {...await getKeyObject(), ...setAttributes};
					if (!await schemaValidator(item)) {
						throw new CustomError.ValidationError(`${JSON.stringify(item)} had a schema validation error when trying to save the item.`);
					}
				}
			}

			const convertValue = (valueKey: string, attribute: string): void => {
				const value: ValueType = returnObject.ExpressionAttributeValues[valueKey];
				let dynamoType;
				try {
					dynamoType = schema.getAttributeType(attribute, value, {"unknownAttributeAllowed": true});
				} catch (e) {} // eslint-disable-line no-empty
				const attributeType = Schema.attributeTypes.findDynamoDBType(dynamoType) as DynamoDBSetTypeResult;

				if (attributeType?.toDynamo && !attributeType.isOfType(value, "fromDynamo")) {
					returnObject.ExpressionAttributeValues[valueKey] = attributeType.toDynamo(value as any);
				}
			};
			Object.entries(returnObject.ExpressionAttributeNames).forEach(([nameKey, attribute]: [string, string]) => {
				const valueKey = nameKey.replace("#a", ":v");
				// A merge mode value is converted by its attribute path below, and a name without a value of its own is a parent in a merge mode path.
				if (valueKey in mergeValuePaths || returnObject.ExpressionAttributeValues[valueKey] === undefined) {
					return;
				}
				convertValue(valueKey, attribute);
			});
			// A merge mode value at a path the schema doesn't define (a `saveUnknown` property) is left as it is: its type would come from the value itself, and only a Set type converts, which a Set value already is.
			const mergeValues = Object.entries(mergeValuePaths);
			if (mergeValues.length > 0) {
				const schemaAttributes = schema.getInternalProperties(internalProperties).attributeSet();
				mergeValues.forEach(([valueKey, attributePath]) => {
					if (schemaAttributes.has(attributePath)) {
						convertValue(valueKey, attributePath);
					}
				});
			}

			// `index` is past every number the update used, including a merged document path's value, which is numbered past its name.
			if (usesEmptyList) {
				const emptyListKey = `:v${index++}`;
				returnObject.ExpressionAttributeValues[emptyListKey] = [];
				returnObject.UpdateExpression.SET = returnObject.UpdateExpression.SET.map((expression: string) => expression.replace(emptyListMarker, emptyListKey));
			}

			returnObject.ExpressionAttributeValues = this.Item.objectToDynamo(returnObject.ExpressionAttributeValues);
			// The top-level attributes the update sets (`#a0 = :v0`), to check the key attributes among them.
			const setValues = returnObject.UpdateExpression.SET.reduce((values: {[attribute: string]: DynamoDB.AttributeValue}, expression: string) => {
				const match = (/^(#a\d+) = (:v\d+)$/u).exec(expression);
				if (match) {
					values[returnObject.ExpressionAttributeNames[match[1]]] = returnObject.ExpressionAttributeValues[match[2]];
				}
				return values;
			}, {});
			await this.getInternalProperties(internalProperties).checkKeyAttributeValues(setValues, {"requireTableKey": false});
			if (Object.keys(returnObject.ExpressionAttributeValues).length === 0) {
				delete returnObject.ExpressionAttributeValues;
			}

			const updateExpression = Object.keys(returnObject.UpdateExpression).reduce((accumulator, key) => {
				const value = returnObject.UpdateExpression[key];

				if (value.length > 0) {
					return `${accumulator}${accumulator.length > 0 ? " " : ""}${key} ${value.join(", ")}`;
				} else {
					return accumulator;
				}
			}, "");
			// DynamoDB rejects an empty update expression, so an update with nothing to change fails here, before it's sent.
			if (updateExpression === "") {
				throw new CustomError.InvalidParameter("The update has nothing to change. Every attribute it names is undefined and not in the schema, or it names none, and DynamoDB rejects an empty update.");
			}
			return {
				...returnObject,
				"UpdateExpression": updateExpression
			};
		};

		const itemify = (item): Promise<any> => itemFromDynamoResponse(this, item).conformToSchema({"customTypesDynamo": true, "checkExpiredItem": true, "type": "fromDynamo", "saveUnknown": true, "modifiers": ["get"], "mapAttributes": true});
		const localSettings: ModelUpdateSettings = settings;
		const updateItemParamsPromise: Promise<DynamoDB.UpdateItemInput> = this.getInternalProperties(internalProperties).table().getInternalProperties(internalProperties).pendingTaskPromise().then(async () => ({
			"Key": this.Item.objectToDynamo(await getKeyObject()),
			"ReturnValues": localSettings.returnValues || "ALL_NEW",
			...returnValuesOnConditionCheckFailure.requestProperty(localSettings.returnValuesOnConditionCheckFailure),
			...utils.merge_objects.main({"combineMethod": "object_combine"})(localSettings.condition ? await localSettings.condition.getInternalProperties(internalProperties).requestObject(this, {"index": {"start": index, "set": (i): void => {
				index = i;
			}}, "conditionString": "ConditionExpression", "conditionStringType": "string"}) : {}, await getUpdateExpressionObject()),
			"TableName": this.getInternalProperties(internalProperties).table().getInternalProperties(internalProperties).name
		}));
		if (settings.return === "request") {
			if (callback) {
				const localCallback: CallbackType<DynamoDB.UpdateItemInput, any> = callback as CallbackType<DynamoDB.UpdateItemInput, any>;
				updateItemParamsPromise.then((params) => localCallback(null, params), (error) => localCallback(error));
				return;
			} else {
				return updateItemParamsPromise;
			}
		}
		const promise = updateItemParamsPromise.then((params) => ddb(instance, "updateItem", params)).catch(async (error) => {
			throw await returnValuesOnConditionCheckFailure.addConditionCheckFailureItem(error, this);
		});

		if (callback) {
			promise.then((response) => response.Attributes ? itemify(response.Attributes) : undefined).then((response) => callback(null, response), (error) => callback(error));
		} else {
			return (async (): Promise<any> => {
				const response = await promise;
				return response.Attributes ? await itemify(response.Attributes) : undefined;
			})();
		}
	}

	// Create
	create (item: Partial<T>): Promise<T>;
	create (item: Partial<T>, callback: CallbackType<T, any>): void;
	create (item: Partial<T>, settings: ItemSaveSettings & {return: "request"}): Promise<DynamoDB.PutItemInput>;
	create (item: Partial<T>, settings: ItemSaveSettings & {return: "request"}, callback: CallbackType<DynamoDB.PutItemInput, any>): void;
	create (item: Partial<T>, settings: ItemSaveSettings): Promise<T>;
	create (item: Partial<T>, settings: ItemSaveSettings, callback: CallbackType<T, any>): void;
	create (item: Partial<T>, settings: ItemSaveSettings & {return: "item"}): Promise<T>;
	create (item: Partial<T>, settings: ItemSaveSettings & {return: "item"}, callback: CallbackType<T, any>): void;
	create (item: Partial<T>, settings?: ItemSaveSettings | CallbackType<T, any> | CallbackType<DynamoDB.PutItemInput, any>, callback?: CallbackType<T, any> | CallbackType<DynamoDB.PutItemInput, any>): void | Promise<T> | Promise<DynamoDB.PutItemInput> {
		if (typeof settings === "function" && !callback) {
			callback = settings;
			settings = {};
		}

		return new this.Item(item as any).save({"overwrite": false, ...settings} as any, callback as any);
	}

	// Delete
	delete (key: InputKey): Promise<void>;
	delete (key: InputKey, callback: CallbackType<void, any>): void;
	delete (key: InputKey, settings: ModelDeleteSettings & {return: "request"}): Promise<DynamoDB.DeleteItemInput>;
	delete (key: InputKey, settings: ModelDeleteSettings & {return: "request"}, callback: CallbackType<DynamoDB.DeleteItemInput, any>): void;
	delete (key: InputKey, settings: ModelDeleteSettings): Promise<void>;
	delete (key: InputKey, settings: ModelDeleteSettings, callback: CallbackType<void, any>): void;
	delete (key: InputKey, settings: ModelDeleteSettings & {return: null}): Promise<void>;
	delete (key: InputKey, settings: ModelDeleteSettings & {return: null}, callback: CallbackType<void, any>): void;
	delete (key: InputKey, settings?: ModelDeleteSettings | CallbackType<void, any> | CallbackType<DynamoDB.DeleteItemInput, any>, callback?: CallbackType<void, any> | CallbackType<DynamoDB.DeleteItemInput, any>): void | Promise<DynamoDB.DeleteItemInput> | Promise<void> {
		if (typeof settings === "function") {
			callback = settings;
			settings = {"return": null};
		}
		if (typeof settings === "undefined") {
			settings = {"return": null};
		}
		if (typeof settings === "object" && !settings.return) {
			settings = {...settings, "return": null};
		}

		const table = this.getInternalProperties(internalProperties).table();

		const getDeleteItemParams = async (settings: ModelDeleteSettings): Promise<DynamoDB.DeleteItemInput> => {
			let deleteItemParams: DynamoDB.DeleteItemInput = {
				"Key": this.Item.objectToDynamo(await this.getInternalProperties(internalProperties).convertKeyToObject(key)),
				"TableName": table.getInternalProperties(internalProperties).name,
				...returnValuesOnConditionCheckFailure.requestProperty(settings.returnValuesOnConditionCheckFailure)
			};

			if (settings.condition) {
				deleteItemParams = {
					...deleteItemParams,
					...await settings.condition.getInternalProperties(internalProperties).requestObject(this)
				};
			}

			return deleteItemParams;
		};

		if (settings.return === "request") {
			if (callback) {
				const localCallback: CallbackType<DynamoDB.DeleteItemInput, any> = callback as CallbackType<DynamoDB.DeleteItemInput, any>;
				getDeleteItemParams(settings).then((params) => localCallback(null, params), (error) => localCallback(error));
				return;
			} else {
				return (async (): Promise<DynamoDB.DeleteItemInput> => {
					const params = await getDeleteItemParams(settings);
					return params;
				})();
			}
		}
		const promise = table.getInternalProperties(internalProperties).pendingTaskPromise().then(() => getDeleteItemParams(settings as ModelDeleteSettings)).then((deleteItemParams) => ddb(table.getInternalProperties(internalProperties).instance, "deleteItem", deleteItemParams)).catch(async (error) => {
			throw await returnValuesOnConditionCheckFailure.addConditionCheckFailureItem(error, this);
		});

		if (callback) {
			promise.then(() => callback(), (error) => callback(error));
		} else {
			return (async (): Promise<void> => {
				await promise;
			})();
		}
	}

	// Get
	get (key: InputKey): Promise<T>;
	get (key: InputKey, callback: CallbackType<T, any>): void;
	get (key: InputKey, settings: ModelGetSettings & {return: "request"}): Promise<DynamoDB.GetItemInput>;
	get (key: InputKey, settings: ModelGetSettings & {return: "request"}, callback: CallbackType<DynamoDB.GetItemInput, any>): void;
	get (key: InputKey, settings: ModelGetSettings): Promise<T>;
	get (key: InputKey, settings: ModelGetSettings, callback: CallbackType<T, any>): void;
	get (key: InputKey, settings: ModelGetSettings & {return: "item"}): Promise<T>;
	get (key: InputKey, settings: ModelGetSettings & {return: "item"}, callback: CallbackType<T, any>): void;
	get (key: InputKey, settings?: ModelGetSettings | CallbackType<T, any> | CallbackType<DynamoDB.GetItemInput, any>, callback?: CallbackType<T, any> | CallbackType<DynamoDB.GetItemInput, any>): void | Promise<DynamoDB.GetItemInput> | Promise<T> {
		if (typeof settings === "function") {
			callback = settings;
			settings = {"return": "item"};
		}
		if (typeof settings === "undefined") {
			settings = {"return": "item"};
		}

		const conformToSchemaSettings: ItemObjectFromSchemaSettings = {"customTypesDynamo": true, "checkExpiredItem": true, "saveUnknown": true, "modifiers": ["get"], "type": "fromDynamo", "mapAttributes": true};
		const itemify = (item: AttributeMap): Promise<ItemCarrier> => itemFromDynamoResponse(this, item).conformToSchema(conformToSchemaSettings);
		const table = this.getInternalProperties(internalProperties).table();

		const getItemParamsMethod = async (settings: ModelGetSettings): Promise<DynamoDB.GetItemInput> => {
			const getItemParams: DynamoDB.GetItemInput = {
				"Key": this.Item.objectToDynamo(await this.getInternalProperties(internalProperties).convertKeyToObject(key)),
				"TableName": table.getInternalProperties(internalProperties).name
			};

			if (settings.consistent !== undefined && settings.consistent !== null) {
				getItemParams.ConsistentRead = settings.consistent;
			}
			if (settings.attributes) {
				getItemParams.ProjectionExpression = settings.attributes.map((attribute, index) => `#a${index}`).join(", ");
				getItemParams.ExpressionAttributeNames = settings.attributes.reduce((accumulator, currentValue, index) => (accumulator[`#a${index}`] = currentValue, accumulator), {});
			}

			return getItemParams;
		};

		if (settings.return === "request") {
			if (callback) {
				const localCallback: CallbackType<DynamoDB.GetItemInput, any> = callback as CallbackType<DynamoDB.GetItemInput, any>;
				getItemParamsMethod(settings).then((getItemParams) => localCallback(null, getItemParams), (error) => localCallback(error));
				return;
			} else {
				return (async (): Promise<any> => {
					const response = await getItemParamsMethod(settings);
					return response;
				})();
			}
		}
		const promise = table.getInternalProperties(internalProperties).pendingTaskPromise().then(async () => {
			return getItemParamsMethod(settings as ModelGetSettings);
		}).then((getItemParams) => ddb(table.getInternalProperties(internalProperties).instance, "getItem", getItemParams));

		if (callback) {
			const localCallback: CallbackType<ItemCarrier, any> = callback as CallbackType<ItemCarrier, any>;
			promise.then((response) => response.Item ? itemify(response.Item) : undefined).then((response) => localCallback(null, response), (error) => callback(error));
		} else {
			return (async (): Promise<any> => {
				const response = await promise;
				return response.Item ? await itemify(response.Item) : undefined;
			})();
		}
	}

	// Serialize Many
	serializeMany (itemsArray: ModelType<ItemCarrier>[] = [], nameOrOptions: SerializerOptions | string): any {
		return this.serializer.getInternalProperties(internalProperties).serializeMany(itemsArray, nameOrOptions);
	}
}


Model.prototype.scan = function (object?: ConditionInitializer): Scan<ItemCarrier> {
	return new Scan(this, object);
};
Model.prototype.query = function (object?: ConditionInitializer): Query<ItemCarrier> {
	return new Query(this, object);
};

// Methods
const customMethodFunctions = (type: "model" | "item"): {set: (name: string, fn: FunctionType) => void; delete: (name: string) => void} => {
	const entryPoint = (self: Model<ItemCarrier>): ItemCarrier | typeof ItemCarrier => type === "item" ? self.Item.prototype : self.Item;
	return {
		"set": function (name: string, fn): void {
			const self: Model<ItemCarrier> = this as any;
			if (!entryPoint(self)[name] || entryPoint(self)[name][Internal.General.internalProperties] && entryPoint(self)[name][Internal.General.internalProperties].type === "customMethod") {
				entryPoint(self)[name] = function (...args): Promise<any> {
					const bindObject = type === "item" ? this : self.Item;
					const cb = typeof args[args.length - 1] === "function" ? args[args.length - 1] : undefined;
					if (cb) {
						const result = fn.bind(bindObject)(...args);
						if (result instanceof Promise) {
							result.then((result) => cb(null, result), (err) => cb(err));
						}
					} else {
						return new Promise((resolve, reject) => {
							const result = fn.bind(bindObject)(...args, (err, result) => {
								if (err) {
									reject(err);
								} else {
									resolve(result);
								}
							});
							if (result instanceof Promise) {
								result.then(resolve).catch(reject);
							}
						});
					}
				};
				entryPoint(self)[name][Internal.General.internalProperties] = {"type": "customMethod"};
			}
		},
		"delete": function (name: string): void {
			const self: Model<ItemCarrier> = this as any;
			if (entryPoint(self)[name] && entryPoint(self)[name][Internal.General.internalProperties] && entryPoint(self)[name][Internal.General.internalProperties].type === "customMethod") {
				entryPoint(self)[name] = undefined;
			}
		}
	};
};
Model.prototype.methods = {
	...customMethodFunctions("model"),
	"item": customMethodFunctions("item")
};
