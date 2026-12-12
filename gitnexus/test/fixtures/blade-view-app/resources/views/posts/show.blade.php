@extends('layouts/app')

@section('content')
    @includeFirst(['posts.custom-header', 'partials.promo'])
    @include('mail::message')

    <?php
    // The closing tag inside a nowdoc is literal text, so is this include.
    $note = <<<'TXT'
        ?> @include('partials.nav')
        TXT;
    /* Blade still compiles <x-alert /> here, before PHP runs. */
    ?>
@endsection
