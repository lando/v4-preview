<?php
namespace ExamplePlugin\Tests;

use ExamplePlugin\Marker;
use PHPUnit\Framework\TestCase;

final class MarkerTest extends TestCase {
  public function testComment(): void {
    $this->assertSame("<!-- example-plugin-active -->", Marker::comment());
  }
}
