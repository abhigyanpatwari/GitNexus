@props(['id' => 'search', 'label' => 'Search'])

<label for="{{ $id }}">{{ $label }}</label>
<input id="{{ $id }}" {{ $attributes }}>
