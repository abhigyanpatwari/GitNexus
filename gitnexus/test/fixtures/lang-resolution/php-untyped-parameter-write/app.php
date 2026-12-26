<?php
class Other {
    function owner() { return 'Other'; }
    function chain() { return $this; }
}
class AuditLog {
    function owner() { return 'AuditLog'; }
    function chain() { return $this; }
    function onlyAudit() { return 'onlyAudit'; }
}

function beforeThenRebind($p) {
    $before = $p->owner();
    $p = new AuditLog();
    $after = $p->owner();
    $p = new Other();
    return [$before, $after, $p->owner()];
}

function receiverOnRhs($p) {
    $before = $p->owner();
    $p = $p->chain();
    return $before;
}

function uniqueBefore($p) {
    $before = $p->onlyAudit();
    $p = new AuditLog();
    return $before;
}

function uniqueFallback($p) {
    return $p->onlyAudit();
}

function typedControl(Other $p) {
    $before = $p->owner();
    $local = new Other();
    $p = new AuditLog();
    return [$before, $local->owner(), $p->owner()];
}

function conditionalWrite($p, $write) {
    $before = $p->owner();
    if ($write) {
        $p = new AuditLog();
        $inside = $p->owner();
    }
    return [$before, $inside ?? '-', $p->owner()];
}

foreach ([new Other(), new AuditLog()] as $argument) {
    echo json_encode(beforeThenRebind($argument)), "\n";
    echo receiverOnRhs($argument), "\n";
    echo json_encode(conditionalWrite($argument, false)), "\n";
    echo json_encode(conditionalWrite($argument, true)), "\n";
    try { echo uniqueBefore($argument), "\n"; }
    catch (Error $e) { echo get_class($e), "\n"; }
}
echo uniqueFallback(new AuditLog()), "\n";
echo json_encode(typedControl(new Other())), "\n";

class Report {
    function where(): Report { return $this; }
    function get() { return 'report'; }
}
class OutsideResult {
    function get() { return 'outside'; }
}
class OutsideBuilder {
    function __call($method, $args) { return new OutsideResult(); }
}

function unknownResult($query) {
    $query = $query->where();
    return $query->get();
}

function knownResult($query) {
    $query = new Report();
    $query = $query->where();
    return $query->get();
}

echo unknownResult(new Report()), "\n";
echo unknownResult(new OutsideBuilder()), "\n";
echo knownResult(new OutsideBuilder()), "\n";

function fixedReport(): Report { return new Report(); }
function knownFactory($query) {
    $query = fixedReport();
    $query = $query->where();
    return $query->get();
}

echo knownFactory(new OutsideBuilder()), "\n";
function inspectArgument($ignored) {}
function observedUnchanged($query) {
    inspectArgument($query);
    $query = $query->where();
    return $query->get();
}
function conditionalInput($query, $replace) {
    if ($replace) $query = new Report();
    $query = $query->where();
    return $query->get();
}
echo observedUnchanged(new OutsideBuilder()), "\n";
echo conditionalInput(new OutsideBuilder(), false), "\n";
echo conditionalInput(new OutsideBuilder(), true), "\n";
