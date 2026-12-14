require "timeout"

job = SolidQueue::Job.where(class_name: ARGV.fetch(0)).order(:id).last!
Timeout.timeout(60, Timeout::Error, "Timed out waiting for #{job.class_name} #{job.id}") do
  sleep 0.25 until job.reload.finished? || job.failed?
end
puts job.status
