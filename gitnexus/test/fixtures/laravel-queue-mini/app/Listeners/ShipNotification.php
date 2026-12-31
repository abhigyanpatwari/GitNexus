<?php

namespace App\Listeners;

use App\Events\OrderShipped;

class ShipNotification
{
    public function handle(OrderShipped $event): void
    {
    }
}