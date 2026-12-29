<?php
class A { function m() { return 'A.m'; } function onlyA() { return 'A.onlyA'; } }
class B { function m() { return 'B.m'; } }

function make(string $name) { return new $name(); }

function rebound(A $p, string $name) {
    $before = $p->m();
    $p = make($name);
    return $before . '/' . $p->m();
}

echo rebound(new A(), 'A'), ' ', rebound(new A(), 'B'), PHP_EOL;

function unicodeReceiver(A $名前, string $name) {
    $名前 = make($name);
    return $名前->m();
}

echo unicodeReceiver(new A(), 'A'), ' ', unicodeReceiver(new A(), 'B'), PHP_EOL;

function uniqueMember(A $p, string $name) {
    $p = make($name);
    return $p->onlyA();
}

foreach (['A', 'B'] as $name) {
    try { echo uniqueMember(new A(), $name), PHP_EOL; }
    catch (Error $error) { echo $error->getMessage(), PHP_EOL; }
}
