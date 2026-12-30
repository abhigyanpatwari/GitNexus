<?php

// Load the project's view() first. Laravel declares its own view() behind
// function_exists, so once Composer's autoloader pulls in the framework's
// helpers.php (left out of this fixture), this one wins and every view()
// call in the app runs it.
require __DIR__ . '/../app/helpers.php';
