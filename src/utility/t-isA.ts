import Object from "@rbxts/object-utils";
import { t } from "@rbxts/t";

// Instances
export const isModuleScript = t.instanceIsA("ModuleScript");
// Natives
export const isBoolean = t.boolean;
export const isNumber = t.number;
export const isString = t.string;
export const isNull = t.nil;
export const isObject = t.table;
export const isArray = t.array(t.any);
export const isFunction = t.callback;
// Sub-Natives
export const isVector3 = t.Vector3;
export const isVector2 = t.Vector2;
export const isColor3 = t.Color3;
export const isCFrame = t.CFrame;
// Non-T
export const isPromise = Promise.is;
// Custom
export const objectSize = (obj: object): number => Object.keys(obj).size();
export const isEmptyObject = (obj: unknown) => isObject(obj) && objectSize(obj) === 0;
export const isInteger = (value: unknown): value is number => isNumber(value) && value % 1 === 0;
