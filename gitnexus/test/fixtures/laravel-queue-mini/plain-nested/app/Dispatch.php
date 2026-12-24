<?php

namespace App;

class Dispatch
{
    public function run(): void
    {
        SomeJob::dispatch()->onQueue('Emails');
    }
}