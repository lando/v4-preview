<?php
namespace ExamplePlugin;

final class Marker {
  public static function comment(): string {
    return "<!-- example-plugin-active -->";
  }
}
