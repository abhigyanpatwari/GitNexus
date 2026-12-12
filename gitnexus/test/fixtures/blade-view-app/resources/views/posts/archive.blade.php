@extends('layouts.app')

@section('title', "Archive @include('partials.promo')")

@section('content')
    <x-card>Archive</x-card>
    <x-badge>New</x-badge>
    <x-mail::message>Sent from a package, not a local view.</x-mail::message>

    @php
        // @include('partials.promo') is PHP text here, not a dependency.
    @endphp

    @includeWhen($archived /* , 'partials.promo' */, 'partials.nav')

    <section>
        @each('posts.row', $posts, 'post', 'posts.empty')
    </section>
@endsection
