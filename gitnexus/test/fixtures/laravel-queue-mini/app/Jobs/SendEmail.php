<?php

namespace App\Jobs;

use Illuminate\Bus\Queueable;
use Illuminate\Foundation\Bus\Dispatchable;

class SendEmail
{
    use Dispatchable;
    use Queueable;

    public function handle(): void
    {
    }
}