<?php
class A { function m() { return 'A'; } }
class B { function m() { return 'B'; } }
function laterVisit(A $p) {
    for ($i = 0; $i < 2; $i++) {
        if ($i) { return $p->m(); }
        $p = new B();
    }
}
function eitherVisit(A $p, bool $takeFirst) {
    for ($i = 0; $i < 2; $i++) {
        if ($takeFirst || $i) { return $p->m(); }
        $p = new B();
    }
}
function firstVisit(A $p) {
    for ($i = 0; $i < 2; $i++) {
        if (!$i) { return $p->m(); }
        $p = new B();
    }
}
function sameType(A $p, bool $takeFirst) {
    for ($i = 0; $i < 2; $i++) {
        if ($takeFirst || $i) { return $p->m(); }
        $p = new A();
    }
}
function beforeWrite(A $p) {
    $before = $p->m();
    for ($i = 0; $i < 2; $i++) {
        if ($i) { return $before . $p->m(); }
        $p = new B();
    }
}
function afterWrite(A $p) {
    for ($i = 0; $i < 2; $i++) {
        $p = new B();
        if ($i) { return $p->m(); }
    }
}
echo 'laterVisit ', laterVisit(new A()), PHP_EOL;
echo 'eitherVisit ', eitherVisit(new A(), true), '/', eitherVisit(new A(), false), PHP_EOL;
echo 'firstVisit ', firstVisit(new A()), PHP_EOL;
echo 'sameType ', sameType(new A(), true), '/', sameType(new A(), false), PHP_EOL;
echo 'beforeWrite ', beforeWrite(new A()), PHP_EOL;
echo 'afterWrite ', afterWrite(new A()), PHP_EOL;
