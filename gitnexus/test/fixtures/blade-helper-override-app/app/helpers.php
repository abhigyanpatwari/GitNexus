<?php

// A project-wide global view() that replaces Laravel's helper (public/index.php
// loads it before the framework's helpers.php, whose function_exists guard
// then skips Laravel's own).
// Calls to view() anywhere in the app run this, not a Blade render.

function view($view = null, $data = [], $mergeData = [])
{
    return [$view, $data, $mergeData];
}
