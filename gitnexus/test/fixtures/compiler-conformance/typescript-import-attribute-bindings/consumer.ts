import type { Sensor } from './service.js' with { 'resolution-mode': 'import' };
import { read } from './mirror.js' with {};

export function collect(sensor: Sensor) { return read() + sensor.read(); }
