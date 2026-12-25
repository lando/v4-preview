<?php

require __DIR__ . '/vendor/autoload.php';

$values = Dotenv\Dotenv::createArrayBacked(__DIR__)->load();
ksort($values);

echo json_encode($values, JSON_UNESCAPED_SLASHES), "\n";
