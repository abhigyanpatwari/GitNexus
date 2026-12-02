<?php

// Load the admin app's view() first. Laravel declares its own view() behind
// function_exists, so once Composer's autoloader pulls in the framework's
// helpers.php (left out of this fixture), this one wins for the admin app.
require __DIR__ . '/../app/helpers.php';
