<?php

// Project functions that shadow Laravel's global helpers inside App\Http\Admin
// (autoloaded through composer.json "files"): an unqualified view() /
// response() there calls these, not Laravel's.

namespace App\Http\Admin;

function view(string $name)
{
    return $name;
}

function response()
{
    return new \stdClass();
}
