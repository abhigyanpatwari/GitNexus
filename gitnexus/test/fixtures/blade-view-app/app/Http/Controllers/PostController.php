<?php

namespace App\Http\Controllers;

use Illuminate\Support\Facades\View;

use function view as render;

class PostController
{
    public function index()
    {
        return view('posts.index', [
            'posts' => [],
            'showPromo' => true,
            'dynamicView' => 'partials.promo',
        ]);
    }

    public function show(int $id)
    {
        return View::make('posts.show', ['id' => $id]);
    }

    public function missing()
    {
        return response()->view('errors.404', [], 404);
    }

    public function aliased(object $post)
    {
        // Laravel's global view() under an imported alias.
        return render('posts.row', ['post' => $post]);
    }

    public function dynamic(string $name)
    {
        return view($name);
    }
}
