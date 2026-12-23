<?php

declare(strict_types=1);

namespace Drupal\Tests\hello\Functional;

use Drupal\Tests\BrowserTestBase;
use PHPUnit\Framework\Attributes\Group;
use PHPUnit\Framework\Attributes\RunTestsInSeparateProcesses;

#[Group('hello')]
#[RunTestsInSeparateProcesses]
final class LoginPageTest extends BrowserTestBase {

  protected $defaultTheme = 'stark';

  public function testLoginPage(): void {
    $this->drupalGet('user/login');
    $this->assertSession()->statusCodeEquals(200);
    $this->assertSession()->fieldExists('name');
  }

}
