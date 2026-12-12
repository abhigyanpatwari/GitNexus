<?php
class User {
    public function save() { return 7; }
}
class Table implements ArrayAccess {
    public function offsetGet(mixed $key): mixed { return new User(); }
    public function offsetExists(mixed $key): bool { return true; }
    public function offsetSet(mixed $key, mixed $value): void {}
    public function offsetUnset(mixed $key): void {}
}
function badObject(array $v) { return $v[new \stdClass()]->save(); }
function badArray(array $v) { return $v[[]]->save(); }
function badParam(array $v, object $key) { return $v[$key]->save(); }
function badFirst(array $v) { return $v[[]][0]->save(); }
function badInner() { $v = [[new User()]]; return $v[0][[]]->save(); }
function badDirect() { return [[new User()]][0][[]]->save(); }
function badDisplay() { return [new User()][[]]->save(); }
function badNested(array $v) { return $v[[[1], 'a' => [2, [3]]]]->save(); }
function validKey(array $v, string $key) { return $v[$key]->save(); }
function validNested(array $v) { return $v[0][new \stdClass()]->save(); }
function validCustom(Table $v) { return $v[[]]->save(); }
function validReassigned(array $v) { $v = new Table(); return $v[[]]->save(); }
class Key { function __construct(&$v) { $v = new Table(); } }
function changeCollection(&$v) { $v = new Table(); return 1; }
function replaceByConstructor(array $v) { return $v[new Key($v)]->save(); }
function replaceByCall(array $v) { return $v[[changeCollection($v)]]->save(); }
function replaceByNestedCall(array $v) { return $v[[[changeCollection($v)]]]->save(); }
