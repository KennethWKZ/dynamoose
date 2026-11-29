import ddb from "./aws/ddb/internal";
import CustomError from "./Error";
import utils from "./utils";
import {Condition, ConditionInitializer, BasicOperators} from "./Condition";
import {Model} from "./Model";
import {Item, itemFromDynamoResponse} from "./Item";
import {CallbackType, ObjectType, ItemArray, SortOrder} from "./General";
import {PopulateItems} from "./Populate";
import Internal from "./Internal";
import {InternalPropertiesClass} from "./InternalPropertiesClass";
const {internalProperties} = Internal.General;

enum ItemRetrieverTypes {
	scan = "scan",
	query = "query"
}
interface ItemRetrieverTypeInformation {
	type: ItemRetrieverTypes;
	pastTense: string;
}

interface ItemRetrieverInternalProperties {
	internalSettings: {
		model: Model<Item>;
		typeInformation: ItemRetrieverTypeInformation;
	};
	settings: {
		condition: Condition;
		sort?: SortOrder | `${SortOrder}`;
		parallel?: number;
		all?: {
			delay?: number;
			max?: number;
		};
		attributes?: string[];
		count?: number;
		consistent?: boolean;
		index?: string;
		startAt?: ObjectType;
		limit?: number;
	}
}

// ItemRetriever is used for both Scan and Query since a lot of the code is shared between the two
// type ItemRetriever = BasicOperators;
abstract class ItemRetriever extends InternalPropertiesClass<ItemRetrieverInternalProperties> {
	getRequest: (this: ItemRetriever) => Promise<any>;
	all: (this: ItemRetriever, delay?: number, max?: number) => this;
	limit: (this: ItemRetriever, value: number) => this;
	startAt: (this: ItemRetriever, value: ObjectType | undefined) => this;
	attributes: (this: ItemRetriever, value: string[]) => this;
	count: (this: ItemRetriever, value?: boolean) => this;
	consistent: (this: ItemRetriever, value?: boolean) => this;
	using: (this: ItemRetriever, value: string) => this ;
	exec (this: ItemRetriever, callback?: any): any {
		let timesRequested = 0;
		const {model} = this.getInternalProperties(internalProperties).internalSettings;
		const table = model.getInternalProperties(internalProperties).table();
		const prepareForReturn = async (result): Promise<any> => {
			if (Array.isArray(result)) {
				result = utils.merge_objects(...result);
			}
			// DynamoDB reports items read before the filter as `ScannedCount` on Query as well as Scan,
			// so only the exposed property name varies by operation — deriving the source field from
			// `pastTense` too would read a `QueriedCount` the API never sends.
			if (this.getInternalProperties(internalProperties).settings.count) {
				return {
					"count": result.Count,
					[`${this.getInternalProperties(internalProperties).internalSettings.typeInformation.pastTense}Count`]: result.ScannedCount
				};
			}
			const array: any = (await Promise.all(result.Items.map(async (item) => await itemFromDynamoResponse(model, item).conformToSchema({"customTypesDynamo": true, "checkExpiredItem": true, "saveUnknown": true, "modifiers": ["get"], "type": "fromDynamo", "mapAttributes": true})))).filter((a) => Boolean(a));
			array.lastKey = result.LastEvaluatedKey ? Array.isArray(result.LastEvaluatedKey) ? result.LastEvaluatedKey.map((key) => model.Item.fromDynamo(key)) : model.Item.fromDynamo(result.LastEvaluatedKey) : undefined;
			array.count = result.Count;
			array[`${this.getInternalProperties(internalProperties).internalSettings.typeInformation.pastTense}Count`] = result.ScannedCount;
			array[`times${utils.capitalize_first_letter(this.getInternalProperties(internalProperties).internalSettings.typeInformation.pastTense)}`] = timesRequested;
			array["populate"] = PopulateItems;
			array["toJSON"] = utils.dynamoose.itemToJSON;
			return array;
		};
		const promise = table.getInternalProperties(internalProperties).pendingTaskPromise().then(() => this.getRequest()).then((request) => {
			const allRequest = (extraParameters = {}): any => {
				let promise: Promise<any> = ddb(table.getInternalProperties(internalProperties).instance, this.getInternalProperties(internalProperties).internalSettings.typeInformation.type as any, {...request, ...extraParameters});
				timesRequested++;

				if (this.getInternalProperties(internalProperties).settings.all) {
					promise = promise.then(async (result) => {
						if (this.getInternalProperties(internalProperties).settings.all.delay && this.getInternalProperties(internalProperties).settings.all.delay > 0) {
							await utils.timeout(this.getInternalProperties(internalProperties).settings.all.delay);
						}

						let lastKey = result.LastEvaluatedKey;
						let requestedTimes = 1;
						while (lastKey && (this.getInternalProperties(internalProperties).settings.all.max === 0 || requestedTimes < this.getInternalProperties(internalProperties).settings.all.max)) {
							if (this.getInternalProperties(internalProperties).settings.all.delay && this.getInternalProperties(internalProperties).settings.all.delay > 0) {
								await utils.timeout(this.getInternalProperties(internalProperties).settings.all.delay);
							}

							const nextRequest: any = await ddb(table.getInternalProperties(internalProperties).instance, this.getInternalProperties(internalProperties).internalSettings.typeInformation.type as any, {...request, ...extraParameters, "ExclusiveStartKey": lastKey});
							timesRequested++;
							result = utils.merge_objects(result, nextRequest);
							// The operation below is safe because right above we are overwriting the entire `result` variable, so there is no chance it'll be reassigned based on an outdated value since it's already been overwritten. There might be a better way to do this than ignoring the rule on the line below.
							result.LastEvaluatedKey = nextRequest.LastEvaluatedKey; // eslint-disable-line require-atomic-updates
							lastKey = nextRequest.LastEvaluatedKey;
							requestedTimes++;
						}

						return result;
					});
				}

				return promise;
			};

			if (this.getInternalProperties(internalProperties).settings.parallel) {
				return Promise.all(new Array(this.getInternalProperties(internalProperties).settings.parallel).fill(0).map((a, index) => allRequest({"Segment": index})));
			} else {
				return allRequest();
			}
		});

		if (callback) {
			promise.then((result) => prepareForReturn(result)).then((result) => callback(null, result), (error) => callback(error));
		} else {
			return (async (): Promise<any> => {
				const result = await promise;
				const finalResult = await prepareForReturn(result);
				return finalResult;
			})();
		}
	}

	constructor (model: Model<Item>, typeInformation: ItemRetrieverTypeInformation, object?: ConditionInitializer) {
		super();

		let condition: Condition;
		try {
			condition = new Condition(object);
		} catch (e) {
			e.message = `${e.message.replace(" is invalid.", "")} is invalid for the ${typeInformation.type} operation.`;
			throw e;
		}

		this.setInternalProperties(internalProperties, {
			"internalSettings": {
				model,
				typeInformation
			},
			"settings": {
				condition
			}
		});
	}
}
Object.getOwnPropertyNames(Condition.prototype).forEach((key: string) => {
	if (!["requestObject", "constructor"].includes(key)) {
		ItemRetriever.prototype[key] = function (this: ItemRetriever, ...args): ItemRetriever {
			Condition.prototype[key].bind(this.getInternalProperties(internalProperties).settings.condition)(...args);
			return this;
		};
	}
});

// A raw condition is one expression string, so a query finds its key conditions in it. The expression is split at its top-level `AND`s (not inside parentheses, and not the `AND` of a `BETWEEN`), and each part that DynamoDB accepts as a key condition can move to the `KeyConditionExpression`. An expression with a top-level `OR` isn't split, because its parts don't all have to be true.
const RAW_KEY_CONDITION_NAME = "(#\\w+|[A-Za-z_]\\w*)";
const RAW_KEY_CONDITIONS: {type: string; regex: RegExp; operators?: {[operator: string]: string}}[] = [
	{"type": "COMPARISON", "regex": new RegExp(`^${RAW_KEY_CONDITION_NAME}\\s*(<=|>=|=|<|>)\\s*(:\\w+)$`, "u"), "operators": {"=": "EQ", "<": "LT", "<=": "LE", ">": "GT", ">=": "GE"}},
	{"type": "BETWEEN", "regex": new RegExp(`^${RAW_KEY_CONDITION_NAME}\\s+BETWEEN\\s+:\\w+\\s+AND\\s+:\\w+$`, "iu")},
	{"type": "BEGINS_WITH", "regex": new RegExp(`^begins_with\\s*\\(\\s*${RAW_KEY_CONDITION_NAME}\\s*,\\s*:\\w+\\s*\\)$`, "u")}
];
function splitRawExpression (expression: string): string[] {
	const parts: string[] = [];
	const tokenRegex = /\(|\)|(?<![#:\w])(?:AND|OR|BETWEEN)(?!\w)/giu;
	let depth = 0;
	let start = 0;
	let betweenPending = false;
	let match: RegExpExecArray;
	while ((match = tokenRegex.exec(expression)) !== null) {
		const token = match[0].toUpperCase();
		if (token === "(") {
			depth++;
		} else if (token === ")") {
			depth--;
		} else if (depth === 0) {
			if (token === "OR") {
				return [expression.trim()];
			} else if (token === "BETWEEN") {
				betweenPending = true;
			} else if (betweenPending) {
				betweenPending = false;
			} else {
				parts.push(expression.slice(start, match.index).trim());
				start = match.index + match[0].length;
			}
		}
	}
	parts.push(expression.slice(start).trim());
	return parts;
}
function removeOuterParentheses (part: string): string {
	while (part.startsWith("(") && part.endsWith(")")) {
		let depth = 0;
		// The first parenthesis must close at the end, as in `(a) AND (b)` it doesn't.
		const closesAtEnd = [...part].every((character, index) => {
			depth += character === "(" ? 1 : character === ")" ? -1 : 0;
			return depth > 0 || index === part.length - 1;
		});
		if (!closesAtEnd) {
			break;
		}
		part = part.slice(1, -1).trim();
	}
	return part;
}
function parseRawKeyCondition (part: string, names: {[name: string]: string}): {attribute: string; type: string; expression: string} | undefined {
	const expression = removeOuterParentheses(part);
	for (const keyCondition of RAW_KEY_CONDITIONS) {
		const match = expression.match(keyCondition.regex);
		if (match) {
			const attribute = match[1].startsWith("#") ? names[match[1]] : match[1];
			const type = keyCondition.operators ? keyCondition.operators[match[2]] : keyCondition.type;
			return attribute ? {attribute, type, expression} : undefined;
		}
	}
}

// The top-level attribute names a filter expression refers to, through `#name` placeholders or bare names. A name after a `.` is a nested segment, and a bare word before `(` is a function, so neither counts.
const FILTER_KEYWORDS = new Set(["AND", "OR", "NOT", "IN", "BETWEEN"]);
function filterAttributeNames (expression: string, names: {[name: string]: string}): string[] {
	return [...expression.matchAll(/(?<![.\w#:])(#\w+|[A-Za-z_]\w*)(?!\w|\s*\()/gu)].map(([, name]) => name.startsWith("#") ? names[name] : FILTER_KEYWORDS.has(name.toUpperCase()) ? undefined : name).filter(Boolean);
}

ItemRetriever.prototype.getRequest = async function (this: ItemRetriever): Promise<any> {
	const {model} = this.getInternalProperties(internalProperties).internalSettings;
	const table = model.getInternalProperties(internalProperties).table();

	const object: any = {
		...await this.getInternalProperties(internalProperties).settings.condition.getInternalProperties(internalProperties).requestObject(model, {"conditionString": "FilterExpression", "conditionStringType": "array"}),
		"TableName": table.getInternalProperties(internalProperties).name
	};

	if (this.getInternalProperties(internalProperties).settings.limit) {
		object.Limit = this.getInternalProperties(internalProperties).settings.limit;
	}
	if (this.getInternalProperties(internalProperties).settings.startAt) {
		object.ExclusiveStartKey = Item.isDynamoObject(this.getInternalProperties(internalProperties).settings.startAt) ? this.getInternalProperties(internalProperties).settings.startAt : model.Item.objectToDynamo(this.getInternalProperties(internalProperties).settings.startAt);
	}
	const indexes = await model.getInternalProperties(internalProperties).getIndexes();
	const isQuery = this.getInternalProperties(internalProperties).internalSettings.typeInformation.type === "query";
	// A condition built with methods gives `FilterExpression` as an array of parts. A raw condition gives a string.
	const rawParts = isQuery && typeof object.FilterExpression === "string" ? splitRawExpression(object.FilterExpression).map((expression) => ({expression, "keyCondition": parseRawKeyCondition(expression, object.ExpressionAttributeNames || {})})) : undefined;
	const comparisonChart = !isQuery ? undefined : rawParts ? rawParts.reduce((chart, {keyCondition}) => {
		if (keyCondition && !chart[keyCondition.attribute]) {
			chart[keyCondition.attribute] = {"type": keyCondition.type};
		}
		return chart;
	}, {}) : await this.getInternalProperties(internalProperties).settings.condition.getInternalProperties(internalProperties).comparisonChart(model);
	if (this.getInternalProperties(internalProperties).settings.index) {
		object.IndexName = this.getInternalProperties(internalProperties).settings.index;
	} else if (isQuery) {
		const indexSpec = utils.find_best_index(indexes, comparisonChart);
		if (!indexSpec.tableIndex) {
			if (!indexSpec.indexName) {
				throw new CustomError.InvalidParameter("Index can't be found for query.");
			}

			object.IndexName = indexSpec.indexName;
		}
	}
	// DynamoDB rejects a NULL key condition value, and an empty string or binary one, so the query fails here, before it's sent.
	// A condition value that is `undefined` already threw when the condition was converted.
	function checkKeyConditionValues (attribute: string, expression: string): void {
		// Every key condition compares with a value, so the expression always has a placeholder.
		expression.match(/:\w+/gu).forEach((placeholder) => {
			const problem = utils.dynamoose.emptyKeyValueProblem(object.ExpressionAttributeValues[placeholder]);
			if (problem) {
				throw new CustomError.InvalidParameter(`The key condition on "${attribute}" ${problem}. A query needs a value for every key condition, and DynamoDB doesn't allow an empty string or binary value for a key attribute.`);
			}
		});
	}
	function moveParameterNames (val, prefix): void {
		// Only names Dynamoose made (`#a0`) move; a raw condition in a group keeps its own names in the filter.
		const entry = Object.entries(object.ExpressionAttributeNames).find((entry) => (/^#a\d+$/).test(entry[0]) && entry[1] === val);
		if (!entry) {
			return;
		}
		const [key, value] = entry;
		const filterExpressionIndex = object.FilterExpression.findIndex((item) => item.includes(key));
		const filterExpression = object.FilterExpression[filterExpressionIndex];
		// Operators that are legal in a FilterExpression but not in a KeyConditionExpression
		// must stay where they are, otherwise DynamoDB rejects the request with
		// "Invalid operator used in KeyConditionExpression".
		if (filterExpression.includes("attribute_exists") || filterExpression.includes("contains") || filterExpression.includes(" IN (") || filterExpression.includes("<>") || filterExpression.startsWith("NOT ")) {
			return;
		}
		checkKeyConditionValues(value as string, filterExpression);
		// A raw condition in a group can already use `#qha` or `:qhv` (or `:qhv_1`), so a number goes after them until neither is taken.
		const placeholders = (number: number): {name: string; value: string} => ({"name": `#${prefix}a${number || ""}`, "value": `:${prefix}v${number || ""}`});
		const isTaken = ({name, value}: {name: string; value: string}): boolean => name in object.ExpressionAttributeNames || Object.keys(object.ExpressionAttributeValues).some((key) => key === value || key.startsWith(`${value}_`));
		let number = 0;
		while (isTaken(placeholders(number))) {
			number++;
		}
		const {"name": newName, "value": newValue} = placeholders(number);
		object.ExpressionAttributeNames[newName] = value;
		delete object.ExpressionAttributeNames[key];

		const valueKey = key.replace("#a", ":v");

		Object.keys(object.ExpressionAttributeValues).filter((key) => key === valueKey || key.startsWith(`${valueKey}_`)).forEach((key) => {
			object.ExpressionAttributeValues[key.replace(new RegExp(":v\\d+"), newValue)] = object.ExpressionAttributeValues[key];
			delete object.ExpressionAttributeValues[key];
		});
		const newExpression = filterExpression.replace(key, newName).replace(new RegExp(valueKey, "g"), newValue);

		object.KeyConditionExpression = `${object.KeyConditionExpression || ""}${object.KeyConditionExpression ? " AND " : ""}${newExpression}`;
		utils.object.delete(object.FilterExpression, filterExpressionIndex);
		const previousElementIndex = filterExpressionIndex === 0 ? 0 : filterExpressionIndex - 1;
		if (object.FilterExpression[previousElementIndex] === "AND") {
			utils.object.delete(object.FilterExpression, previousElementIndex);
		}
	}
	let queryKeyAttributes: string[] | undefined;
	if (isQuery) {
		const index = utils.array_flatten(Object.values(indexes)).find((index) => index.IndexName === object.IndexName) || indexes.TableIndex;
		const {"hash": hashKeys, "range": rangeKeys} = index.KeySchema.reduce((res, item) => {
			res[item.KeyType.toLowerCase()].push(item.AttributeName);
			return res;
		}, {"hash": [], "range": []} as {[key: string]: string[]});
		queryKeyAttributes = [...hashKeys, ...rangeKeys];

		// Enforce DynamoDB's native multi-attribute query rules client-side so a malformed
		// query fails fast with a clear error instead of emitting a request DynamoDB rejects.
		// Only multi-attribute keys are validated; single-attribute behavior is unchanged.
		if (hashKeys.length > 1 || rangeKeys.length > 1) {
			const KEY_CONDITION_TYPES = new Set(["EQ", "LE", "LT", "GE", "GT", "BETWEEN", "BEGINS_WITH"]);
			// Every partition-key attribute must be conditioned with equality.
			for (const attr of hashKeys) {
				if (comparisonChart[attr]?.type !== "EQ") {
					throw new CustomError.InvalidParameter(`Query on multi-attribute index "${object.IndexName}" requires an equality condition on every partition key attribute ("${attr}" is missing or not an equality).`);
				}
			}
			// Sort-key attributes must be conditioned left-to-right with no gaps, and a
			// non-equality condition may only be the last conditioned sort attribute.
			let ended = false;
			let sawInequality = false;
			for (const attr of rangeKeys) {
				const t = comparisonChart[attr]?.type;
				const isKeyCondition = typeof t === "string" && KEY_CONDITION_TYPES.has(t);
				if (!isKeyCondition) {
					ended = true;
					continue;
				}
				if (ended) {
					throw new CustomError.InvalidParameter(`Query on multi-attribute index "${object.IndexName}" must condition sort key attributes left-to-right with no gaps ("${attr}" is conditioned after an unconditioned attribute).`);
				}
				if (sawInequality) {
					throw new CustomError.InvalidParameter(`Query on multi-attribute index "${object.IndexName}" allows a non-equality condition only as the last sort key condition ("${attr}" follows one).`);
				}
				if (t !== "EQ") {
					sawInequality = true;
				}
			}
		}

		// Each key attribute needs a UNIQUE placeholder prefix. The first attribute
		// keeps the legacy "qh"/"qr" prefix so single-attribute queries emit identical
		// params; later attributes get a numeric suffix (qh1, qr1, ...).
		if (rawParts) {
			// A raw condition keeps its own names and values; only its key condition parts move.
			const keyConditionParts: string[] = [];
			const movedAttributes: string[] = [];
			const moveRawKeyCondition = (attribute: string, onlyEquality: boolean): string | undefined => {
				const partIndex = rawParts.findIndex(({keyCondition}) => keyCondition?.attribute === attribute && (!onlyEquality || keyCondition.type === "EQ"));
				if (partIndex === -1) {
					return undefined;
				}
				const [{keyCondition}] = rawParts.splice(partIndex, 1);
				checkKeyConditionValues(attribute, keyCondition.expression);
				keyConditionParts.push(keyCondition.expression);
				movedAttributes.push(attribute);
				return keyCondition.type;
			};
			hashKeys.forEach((attr) => moveRawKeyCondition(attr, true));
			// Sort attributes move left-to-right, until one is missing or isn't an equality.
			rangeKeys.every((attr) => moveRawKeyCondition(attr, false) === "EQ");
			// DynamoDB allows one condition per key attribute, and rejects a key attribute in the filter expression.
			const extraKeyCondition = rawParts.find(({keyCondition}) => keyCondition && movedAttributes.includes(keyCondition.attribute));
			if (extraKeyCondition) {
				throw new CustomError.InvalidParameter(`A query can have only one condition on the key attribute "${extraKeyCondition.keyCondition.attribute}", but the raw condition has "${extraKeyCondition.expression}" as well. Combine them, for example with BETWEEN.`);
			}
			if (keyConditionParts.length > 0) {
				object.KeyConditionExpression = keyConditionParts.join(" AND ");
			}
			if (rawParts.length > 0) {
				object.FilterExpression = rawParts.map(({expression}) => expression).join(" AND ");
			} else {
				delete object.FilterExpression;
			}
		} else {
			hashKeys.forEach((attr, idx) => moveParameterNames(attr, idx === 0 ? "qh" : `qh${idx}`));
			// Sort attributes move left-to-right. moveParameterNames is a no-op for any
			// attribute not present as a condition (verified: early-return at L193-195).
			rangeKeys.forEach((attr, idx) => moveParameterNames(attr, idx === 0 ? "qr" : `qr${idx}`));
		}
	}
	if (this.getInternalProperties(internalProperties).settings.consistent) {
		object.ConsistentRead = this.getInternalProperties(internalProperties).settings.consistent;
	}
	if (this.getInternalProperties(internalProperties).settings.count) {
		object.Select = "COUNT";
	}
	if (this.getInternalProperties(internalProperties).settings.parallel) {
		object.TotalSegments = this.getInternalProperties(internalProperties).settings.parallel;
	}
	if (this.getInternalProperties(internalProperties).settings.sort === SortOrder.descending) {
		object.ScanIndexForward = false;
	}
	if (this.getInternalProperties(internalProperties).settings.attributes) {
		if (!object.ExpressionAttributeNames) {
			object.ExpressionAttributeNames = {};
		}

		object.ProjectionExpression = this.getInternalProperties(internalProperties).settings.attributes.map((attribute) => {
			let expressionAttributeName = "";

			expressionAttributeName = (Object.entries(object.ExpressionAttributeNames).find((entry) => entry[1] === attribute) || [])[0];
			if (!expressionAttributeName) {
				const nextIndex = (Object.keys(object.ExpressionAttributeNames).map((item) => parseInt(item.replace("#a", ""))).filter((item) => !isNaN(item)).reduce((existing, item) => Math.max(item, existing), 0) || 0) + 1;
				expressionAttributeName = `#a${nextIndex}`;
				object.ExpressionAttributeNames[expressionAttributeName] = attribute;
			}

			return expressionAttributeName;
		}).sort().join(", ");
	}

	if (object.FilterExpression && Array.isArray(object.FilterExpression)) {
		object.FilterExpression = utils.dynamoose.convertConditionArrayRequestObjectToString(object.FilterExpression);
	}
	if (object.FilterExpression === "") {
		delete object.FilterExpression;
	}
	// DynamoDB refuses a filter on a key attribute of the queried table or index ("Filter Expression can only contain non-primary key attributes"), and some local emulators accept it, so the query fails here, before it's sent.
	if (queryKeyAttributes && object.FilterExpression) {
		// A filter always comes with ExpressionAttributeNames: conditions build them, and a raw condition object must have them.
		const filtered = filterAttributeNames(object.FilterExpression, object.ExpressionAttributeNames);
		const keyAttribute = queryKeyAttributes.find((attribute) => filtered.includes(attribute));
		if (keyAttribute) {
			const target = object.IndexName ? `index "${object.IndexName}"` : `table "${object.TableName}"`;
			throw new CustomError.InvalidParameter(`The query on ${target} filters on its key attribute "${keyAttribute}", which DynamoDB refuses. A key attribute takes only a key condition (=, <, <=, >, >=, BETWEEN or begins_with). For a set of values, run one query per value, or query an index where "${keyAttribute}" isn't a key.`);
		}
	}

	return object;
};
interface ItemRetrieverResponse<T> extends ItemArray<T> {
	lastKey?: ObjectType;
	count: number;
}
export interface ScanResponse<T> extends ItemRetrieverResponse<T> {
	scannedCount: number;
	timesScanned: number;
}
export interface QueryResponse<T> extends ItemRetrieverResponse<T> {
	queriedCount: number;
	timesQueried: number;
}
interface SettingDefinition {
	name: string;
	only?: string[];
	boolean?: boolean;
	settingsName?: string;
}
const settings: (SettingDefinition | string)[] = [
	"limit",
	"startAt",
	"attributes",
	{"name": "count", "boolean": true},
	{"name": "consistent", "boolean": true},
	{"name": "using", "settingsName": "index"}
];
settings.forEach((item) => {
	ItemRetriever.prototype[(item as SettingDefinition).name || (item as string)] = function (value): ItemRetriever {
		const key: string = (item as SettingDefinition).settingsName || (item as SettingDefinition).name || (item as string);
		// A boolean setting is turned on when called without a value.
		this.getInternalProperties(internalProperties).settings[key] = (item as SettingDefinition).boolean ? value !== false : value;
		return this;
	};
});
ItemRetriever.prototype.all = function (this: ItemRetriever, delay = 0, max = 0): ItemRetriever {
	this.getInternalProperties(internalProperties).settings.all = {delay, max};
	return this;
};

export interface Scan<T> extends ItemRetriever, BasicOperators<Scan<T>> {
	exec(): Promise<ScanResponse<T>>;
	exec(callback: CallbackType<ScanResponse<T>, any>): void;
}

export class Scan<T> extends ItemRetriever { // eslint-disable-line @typescript-eslint/no-unsafe-declaration-merging
	exec (callback?: CallbackType<ScanResponse<T>, any>): Promise<ScanResponse<T>> | void {
		return super.exec(callback);
	}

	parallel (value: number): Scan<T> {
		this.getInternalProperties(internalProperties).settings.parallel = value;
		return this;
	}

	constructor (model: Model<Item>, object?: ConditionInitializer) {
		super(model, {"type": ItemRetrieverTypes.scan, "pastTense": "scanned"}, object);
	}
}

export interface Query<T> extends ItemRetriever, BasicOperators<Query<T>> {
	exec(): Promise<QueryResponse<T>>;
	exec(callback: CallbackType<QueryResponse<T>, any>): void;
}

export class Query<T> extends ItemRetriever { // eslint-disable-line @typescript-eslint/no-unsafe-declaration-merging
	exec (callback?: CallbackType<QueryResponse<T>, any>): Promise<QueryResponse<T>> | void {
		return super.exec(callback);
	}

	sort (order: SortOrder | `${SortOrder}`): Query<T> {
		this.getInternalProperties(internalProperties).settings.sort = order;
		return this;
	}

	constructor (model: Model<Item>, object?: ConditionInitializer) {
		super(model, {"type": ItemRetrieverTypes.query, "pastTense": "queried"}, object);
	}
}
