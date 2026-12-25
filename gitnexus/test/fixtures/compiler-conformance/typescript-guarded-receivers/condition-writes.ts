import { Red, Blue } from './contracts.js';

export function writeInCondition(value: Red | Blue, other: Blue) {
  if (value.kind === 'red' && (value = other)) value.save();
}
export function constructorWrite(value: Red | Blue, other: Blue) {
  if (value instanceof Red && (value = other)) value.save();
}
export function negativeWrite(value: Red | Blue, other: Red) {
  if (!(value instanceof Red) && (value = other)) value.save();
}
export function shortCircuit(value: Red | Blue, other: Blue) {
  value instanceof Red && (value = other) && value.save();
}
export function conditional(value: Red | Blue, other: Blue) {
  return value instanceof Red && (value = other) ? value.save() : undefined;
}
export function alreadyAssigned(value: Red | Blue, other: Blue) {
  if ((value = other) && value instanceof Blue) value.save();
}
