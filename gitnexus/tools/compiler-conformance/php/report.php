<?php
declare(strict_types=1);

final class ConformanceException extends RuntimeException
{
}

if (PHP_VERSION_ID < 80200) {
    throw new ConformanceException('PHP conformance requires PHP 8.2 or newer');
}

$file = realpath(__DIR__ . '/../../../test/fixtures/compiler-conformance/php-dispatch/Dispatch.php');
require_once $file;

$calls = [];

// The callee's frame gives the call site. Its declaring class distinguishes
// parent::send() from self::send() even though both execute on the same object.
function observe(): void
{
    global $calls, $file;
    [, $target, $caller] = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 3);
    $method = new ReflectionMethod($target['class'], $target['function']);
    $origin = isset($caller['class'])
        ? new ReflectionMethod($caller['class'], $caller['function'])
        : new ReflectionFunction($caller['function']);
    if ($target['file'] !== $file || $origin->getFileName() !== $file || $method->getFileName() !== $file) {
        throw new ConformanceException('Expected a call inside the PHP fixture');
    }
    $calls[] = [
        'line' => $target['line'],
        'name' => $method->getName(),
        'id' => $method->getStartLine(),
        'from' => $origin->getStartLine(),
    ];
}

exercise(new Retry(), new Refresh());
try {
    invalid(new Stop());
    throw new ConformanceException('Missing PHP dispatch error');
} catch (Error $error) {
    $message = $error->getMessage();
    if ($error->getFile() !== $file || !preg_match('/^Call to a member function (\w+)\(\) on \w+$/D', $message, $match)) {
        throw $error;
    }
    $rejected = ['line' => $error->getLine(), 'name' => $match[1], 'message' => $message];
}

// Include uncalled declarations too, without counting inherited methods twice.
$definitions = [];
foreach (get_declared_classes() as $class) {
    $type = new ReflectionClass($class);
    if ($type->getFileName() !== $file) {
        continue;
    }
    foreach ($type->getMethods() as $method) {
        if ($method->getDeclaringClass()->getName() === $class) {
            $definitions[] = ['line' => $method->getStartLine(), 'name' => $method->getName()];
        }
    }
}

echo json_encode(compact('file', 'definitions', 'calls', 'rejected'), JSON_THROW_ON_ERROR);
