<?php

namespace App\MessageHandler;

use App\Entity\Video;
use App\Message\TranscodeVideo;
use Doctrine\ORM\EntityManagerInterface;
use Symfony\Component\DependencyInjection\Attribute\Autowire;
use Symfony\Component\EventDispatcher\Attribute\AsEventListener;
use Symfony\Component\Messenger\Attribute\AsMessageHandler;
use Symfony\Component\Messenger\Event\WorkerMessageFailedEvent;
use Symfony\Component\Process\Process;

final readonly class TranscodeVideoHandler
{
    public function __construct(
        private EntityManagerInterface $db,
        #[Autowire('%kernel.project_dir%/var/videos')] private string $dir,
    ) {}

    #[AsMessageHandler]
    public function transcode(TranscodeVideo $job): void
    {
        $this->setStatus($job, 'processing');
        $dir = "$this->dir/$job->id";
        $this->ffmpeg("$dir/upload", '-vf', 'scale=160:120', '-movflags', '+faststart', "$dir/video.mp4");
        $this->ffmpeg("$dir/upload", '-frames:v', '1', "$dir/poster.jpg");
        $this->setStatus($job, 'done');
    }

    #[AsEventListener]
    public function onFailure(WorkerMessageFailedEvent $event): void
    {
        $job = $event->getEnvelope()->getMessage();
        if ($job instanceof TranscodeVideo) {
            $queued = $event->willRetry() && $event->getReceiverName() === 'async';
            $this->setStatus($job, $queued ? 'queued' : 'failed');
        }
    }

    private function ffmpeg(string $input, string ...$output): void
    {
        new Process([
            'ffmpeg', '-v', 'error', '-y',
            '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska', '-i', $input,
            ...$output,
        ], timeout: null)->mustRun();
    }

    private function setStatus(TranscodeVideo $job, string $status): void
    {
        $this->db->find(Video::class, $job->id)->status = $status;
        $this->db->flush();
    }
}
