<?php

namespace App\MessageHandler;

use App\Message\SendPing;
use Psr\Log\LoggerInterface;
use Symfony\Component\Messenger\Attribute\AsMessageHandler;

#[AsMessageHandler]
final class SendPingHandler
{
    public function __construct(private LoggerInterface $logger) {}

    public function __invoke(SendPing $message): void
    {
        if ($message->text === 'boom') {
            throw new \RuntimeException('ping exploded');
        }

        $this->logger->warning('ping handled: {text}', ['text' => $message->text]);
    }
}
