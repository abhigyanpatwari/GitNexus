<?php

namespace App;

use App\Events\OrderShipped;

class EventDispatch
{
    public function run(): void
    {
        event(new OrderShipped());
    }
}