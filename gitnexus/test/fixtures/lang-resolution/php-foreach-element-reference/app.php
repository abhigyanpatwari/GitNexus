<?php
use function extract as importValues;
class A { function m() { return 'A'; } }
class B { function m() { return 'B'; } }
function singleToA(A $p) { $rows = [new B()]; foreach ($rows as &$p) {} $rows[0] = new A(); return $p->m(); }
function singleToB(A $p) { $rows = [new A()]; foreach ($rows as &$p) {} $rows[0] = new B(); return $p->m(); }
function emptyRows(A $p) { $rows = []; foreach ($rows as &$p) {} $rows[0] = new B(); return $p->m(); }
function earlierElement(A $p) { $rows = [new A(), new B()]; foreach ($rows as &$p) {} $rows[0] = new A(); return $p->m(); }
function lastElement(A $p) { $rows = [new A(), new B()]; foreach ($rows as $key => &$p) {} $rows[1] = new A(); return $p->m(); }
function changedBefore(A $p) { $rows = [new B()]; $rows[0] = new A(); foreach ($rows as &$p) {} return $p->m(); }
function appended(A $p) { $rows = [new B()]; foreach ($rows as &$p) {} $rows[] = new A(); $rows[1] = new A(); return $p->m(); }
function replacedArray(A $p) { $rows = [new B()]; foreach ($rows as &$p) {} $rows = [new A()]; $rows[0] = new A(); return $p->m(); }
function removedElement(A $p) { $rows = [new B()]; foreach ($rows as &$p) {} unset($rows[0]); $rows[0] = new A(); return $p->m(); }
function detached(A $p) { $rows = [new A()]; foreach ($rows as &$p) {} unset($p); $p = new B(); $rows[0] = new A(); return $p->m(); }
function pickedIndex(A $p, int $index) { $rows = [new B(), new B()]; foreach ($rows as &$p) {} $rows[$index] = new A(); return $p->m(); }
function maybeRows(A $p, bool $fill) { $rows = []; if ($fill) { $rows = [new B()]; } foreach ($rows as &$p) {} $rows[0] = new B(); return $p->m(); }
function stopsEarly(A $p, bool $stop) { $rows=[new B(),new B()]; foreach ($rows as &$p) { if($stop) break; } $rows[0]=new A(); return $p->m(); }
function sharedTargets(A $p, A $q) { $rows=[new B()]; foreach ($rows as &$p) {} foreach ($rows as &$q) {} $p = new A(); return $q->m(); }
function parameterRows(A $p, array $other) { $rows=[new A()]; foreach ($rows as &$p) {} foreach ($other as &$p) {} $rows[0]=new B(); return $p->m(); }
function extracted(A $p, bool $overwrite) { $rows=[new B()]; foreach ($rows as &$p) {} if ($overwrite) extract(['p'=>new A()]); return $p->m(); }
function changeElement(array &$values, bool $overwrite) { if ($overwrite) $values[0]=new A(); }
function escapedArray(A $p, bool $overwrite) { $rows=[new B()]; foreach ($rows as &$p) {} changeElement($rows, $overwrite); return $p->m(); }
function referencedLiteral(A $p, bool $overwrite) { $cell=new B(); $rows=[&$cell]; foreach ($rows as &$p) {} if ($overwrite) $cell=new A(); return $p->m(); }
class ChangeSession { function __construct(bool $replace) { if($replace) $_SESSION[0] = new A(); } }
function importedExtract(A $p, bool $overwrite) { $rows=[new B()]; foreach ($rows as &$p) {} if ($overwrite) importValues(['p'=>new A()]); return $p->m(); }
function globalSlots(A $p, bool $overwrite) { $_SESSION=[new B()]; foreach ($_SESSION as &$p) {} new ChangeSession($overwrite); return $p->m(); }
foreach (['singleToA','singleToB','emptyRows','earlierElement','lastElement','changedBefore','appended','replacedArray','removedElement','detached'] as $name) echo $name, ' ', $name(new A()), PHP_EOL;
echo 'pickedIndex ', pickedIndex(new A(),0), '/', pickedIndex(new A(),1), PHP_EOL;
echo 'maybeRows ', maybeRows(new A(),false), '/', maybeRows(new A(),true), PHP_EOL;
echo 'stopsEarly ', stopsEarly(new A(),false), '/', stopsEarly(new A(),true), PHP_EOL;
echo 'sharedTargets ', sharedTargets(new A(),new A()), PHP_EOL;
echo 'parameterRows ', parameterRows(new A(),[]), '/', parameterRows(new A(),[new A()]), PHP_EOL;
foreach (['extracted','escapedArray','referencedLiteral','importedExtract','globalSlots'] as $name) echo $name, ' ', $name(new A(),false), '/', $name(new A(),true), PHP_EOL;
