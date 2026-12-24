<?php

namespace App;

use App\EventDispatch;
use App\Jobs\SendEmail;

class Dispatch
{
    public function run(): void
    {
        SendEmail::dispatch()->onQueue('Emails');
        (new EventDispatch())->run();
    }
}