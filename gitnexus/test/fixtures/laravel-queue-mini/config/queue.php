<?php

return [
    'default' => 'redis',
    'connections' => [
        'redis' => [
            'driver' => 'redis',
        ],
        'sync_alias' => [
            'driver' => 'sync',
        ],
    ],
];