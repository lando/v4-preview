<?php
$redis = new Redis();
$redis->connect('cache', 6379);
echo 'visits: ' . $redis->incr('visits') . "\n";
