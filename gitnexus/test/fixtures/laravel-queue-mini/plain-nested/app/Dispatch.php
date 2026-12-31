<?php

namespace App;

use App\Jobs\SomeJob;

class Dispatch
{
    public function run(): void
    {
        SomeJob::dispatch()->onQueue('Emails');
    }
}