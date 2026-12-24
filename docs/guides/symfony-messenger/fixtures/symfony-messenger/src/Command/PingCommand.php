<?php

namespace App\Command;

use App\Message\SendPing;
use Symfony\Component\Console\Attribute\Argument;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Command\Command;
use Symfony\Component\Messenger\MessageBusInterface;

#[AsCommand(name: 'app:ping', description: 'Queue a SendPing message.')]
final class PingCommand
{
    public function __construct(private MessageBusInterface $bus) {}

    public function __invoke(#[Argument] string $text): int
    {
        $this->bus->dispatch(new SendPing($text));

        return Command::SUCCESS;
    }
}
