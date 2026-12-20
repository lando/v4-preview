<?php
declare(strict_types=1);

$base = __DIR__ . '/var';
$stop = false;
pcntl_async_signals(true);
pcntl_signal(SIGTERM, function () use (&$stop): void {
    echo "stopping after the current job\n";
    $stop = true;
});

function save_job(string $file, array $job): void
{
    file_put_contents($file . '.tmp', json_encode($job, JSON_UNESCAPED_SLASHES) . "\n");
    rename($file . '.tmp', $file);
}

function run(array $command): bool
{
    $process = proc_open($command, [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['pipe', 'w']], $pipes);
    if (!is_resource($process)) {
        return false;
    }
    $errors = stream_get_contents($pipes[2]);
    fclose($pipes[2]);
    $code = proc_close($process);
    if ($code !== 0) {
        fwrite(STDERR, trim($errors) . "\n");
    }
    return $code === 0;
}

// This demo runs one worker, so a job still marked processing at startup was cut off by a crash.
foreach (glob("$base/jobs/*.json") ?: [] as $file) {
    $job = json_decode((string) file_get_contents($file), true);
    if (is_array($job) && ($job['status'] ?? '') === 'processing') {
        $job['status'] = 'queued';
        save_job($file, $job);
        echo "requeued {$job['id']}\n";
    }
}

echo "worker ready\n";
while (!$stop) {
    $worked = false;
    foreach (glob("$base/jobs/*.json") ?: [] as $file) {
        if ($stop) {
            break;
        }
        $job = json_decode((string) file_get_contents($file), true);
        if (!is_array($job) || ($job['status'] ?? '') !== 'queued') {
            continue;
        }
        $worked = true;
        $id = $job['id'];
        $job['status'] = 'processing';
        save_job($file, $job);
        echo "transcoding $id\n";

        if (!is_dir("$base/outputs")) {
            mkdir("$base/outputs", 0775, true);
        }
        $input = dirname($base) . '/' . $job['source'];
        $video = "var/outputs/$id.mp4";
        $poster = "var/outputs/$id.jpg";
        $read = ['ffmpeg', '-v', 'error', '-y', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska', '-i', $input];
        $ok = run([...$read, '-vf', 'scale=160:120', '-movflags', '+faststart', dirname($base) . "/$video"])
            && run([...$read, '-frames:v', '1', dirname($base) . "/$poster"]);

        if ($ok) {
            $job['status'] = 'done';
            $job['outputs'] = ['video' => $video, 'poster' => $poster];
        } elseif ($stop) {
            $job['status'] = 'queued';
        } else {
            $job['status'] = 'failed';
        }
        save_job($file, $job);
        echo "$id {$job['status']}\n";
    }
    if (!$worked && !$stop) {
        sleep(1);
    }
}
echo "worker stopped\n";
