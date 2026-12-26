import ui = require('./ui.js');
import { View as Direct, View as $Badge, View as _Name, View as Σ, View as é } from './ui.js';

declare global {
  namespace JSX {
    interface IntrinsicElements { label: {}; 'Panel-hint': {} }
  }
}

export interface Factory {
  <Value extends ui.Named>(item: Value): Value;
  new <Item extends ui.Named>(item: Item): ui.Panel;
}

export function grid() {
  const Card = ui.View;
  const Banner = Direct;
  return [
    <Card<ui.Named> title={ui.label()} />,
    <Card title="a"></Card>,
    <Banner title={ui.label()} />,
    <$Badge title="b" />, <_Name title="c" />, <Σ title="d" />, <é title="e" />,
  ];
}

export function local() {
  function View(props: ui.Named) { return props.title; }
  const Card = View;
  return <Card title={ui.label()} />;
}

export function tags() {
  const label = ui.label;
  return [<label />, <Panel-hint />, label()];
}

export function localRegistry() {
  const ui = {View(props: {title:string}){return props.title;},label(){return 'local';}};
  return [ui.View({title:ui.label()}), <ui.View title={ui.label()} />];
}
