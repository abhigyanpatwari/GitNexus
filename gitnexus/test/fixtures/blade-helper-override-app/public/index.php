<?php

// Load the project's view() before Composer's autoloader pulls in Laravel's
// helpers.php: Laravel declares its view() behind function_exists, so this
// one wins and every view() call in the app runs it.
require __DIR__ . '/../app/helpers.php';
require __DIR__ . '/../vendor/autoload.php';
