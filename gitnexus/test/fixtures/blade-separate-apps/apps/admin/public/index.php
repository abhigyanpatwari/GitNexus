<?php

// Load the admin app's view() before Composer's autoloader pulls in
// Laravel's helpers.php, whose function_exists guard then skips its own.
require __DIR__ . '/../app/helpers.php';
require __DIR__ . '/../vendor/autoload.php';
