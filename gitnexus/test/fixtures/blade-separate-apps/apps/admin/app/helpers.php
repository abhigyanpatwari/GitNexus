<?php

// The admin app's own global view(), loaded by apps/admin/public/index.php
// before Laravel's helpers. The shop app never loads this file, so its
// view() calls still render Blade views.

function view($view = null, $data = [], $mergeData = [])
{
    return [$view, $data, $mergeData];
}
