<?php
namespace Deployer;

require 'recipe/common.php';

set('application', 'deployer-demo');
set('repository', '/app');
set('shared_files', []);
set('shared_dirs', []);
set('writable_dirs', []);

host('rehearsal')
    ->setHostname('sshd')
    ->setRemoteUser('www-data')
    ->setDeployPath('/var/www/site')
    ->setIdentityFile('~/.ssh/deploy_key')
    ->set('forward_agent', false)
    ->setSshArguments([
        '-o', 'IdentitiesOnly=yes',
        '-o', 'StrictHostKeyChecking=accept-new',
    ]);

task('deploy', [
    'deploy:prepare',
    'deploy:publish',
]);

after('deploy:failed', 'deploy:unlock');
