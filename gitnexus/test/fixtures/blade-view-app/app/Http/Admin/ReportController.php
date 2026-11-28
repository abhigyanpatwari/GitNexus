<?php

namespace App\Http\Admin;

class ReportController
{
    public function index()
    {
        // App\Http\Admin\view (app/Support/helpers.php), not a Blade render.
        return view('posts.index');
    }

    public function show()
    {
        // App\Http\Admin\response, so ->view() is not Laravel's either.
        return response()->view('posts.show');
    }

    public function legacy()
    {
        // Fully qualified: Laravel's global helper, still a render.
        return \view('posts.archive', ['archived' => true, 'posts' => []]);
    }
}
