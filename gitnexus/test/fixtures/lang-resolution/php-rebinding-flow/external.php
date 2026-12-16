<?php
namespace External;
require_once __DIR__ . '/app.php';
// The same public function can receive a different Closure from another file.
echo 'externalFactory ', \factory(make: fn() => new \B(), p: new \A()), PHP_EOL;
