<?php

namespace App\Http;

use App\Models\Order;
use App\Models\User;
use Illuminate\Support\Facades\DB;

class OrderController
{
    public function index()
    {
        User::where('active', 1)->first();
        User::create(['name' => 'x']);
        Order::find(42);
        DB::table('app_users')->where('id', 1);
    }
}