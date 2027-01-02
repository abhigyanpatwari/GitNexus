import * as ui from './ui.js';
import { View } from './ui.js';

export function preview() {
  const Card = ui.View;
  const saved = ui.label;
  const Open = Card;
  return [<Card title={saved()} />, <Open title="open" />, <View title={ui.label()} />];
}

export function buttons() {
  const copy = ui.label;
  return ui.label() + copy();
}
