<?php

// Shape of Laravel's own helper: the framework's global view(), not a
// project override.

if (! function_exists('view')) {
    function view($view = null, $data = [], $mergeData = [])
    {
        return app('view')->make($view, $data, $mergeData);
    }
}
