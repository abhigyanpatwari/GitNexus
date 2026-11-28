<?php

// A project-wide global view() that replaces Laravel's helper (loaded before
// the framework's helpers.php, whose function_exists guard then skips it).
// Calls to view() anywhere in the app run this, not a Blade render.

function view($view = null, $data = [], $mergeData = [])
{
    return [$view, $data, $mergeData];
}
