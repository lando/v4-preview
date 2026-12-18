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
    ->setIdentityFile('/app/.lando/ssh/deploy_key')
    ->setSshArguments([
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=/dev/null',
    ]);

task('deploy', [
    'deploy:prepare',
    'deploy:publish',
]);

after('deploy:failed', 'deploy:unlock');
