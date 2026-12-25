import { Box as Selected } from './api.js';
import * as lib from './api.js';
interface Joined { decoy: number; }
enum Status { Unknown }
export function use(value: Selected.Joined, status: Selected.Status) { return value.left + status; }
export function nested(value: lib.Box.Joined, status: lib.Box.Status) { return value.right + status; }
