# frozen_string_literal: true

major, minor = RUBY_VERSION.split('.').map(&:to_i)
abort 'Ruby conformance requires Ruby 3.2 or newer' if major < 3 || (major == 3 && minor < 2)

file = File.realpath('../../../test/fixtures/compiler-conformance/ruby-dispatch/dispatch.rb', __dir__)
require file

class FixtureLocationError < StandardError; end

# The receiver can inherit a method. Trace its defining class, not the
# receiver's class. Only calls made inside exercise belong to the project.
stack = []
trace = TracePoint.new(:call, :return) do |event|
  next unless event.path == file

  if event.event == :return
    stack.pop
    next
  end

  source, target = event.defined_class.instance_method(event.method_id).source_location
  raise FixtureLocationError, 'Expected a method in the Ruby fixture' unless source == file

  unless stack.empty?
    site = caller_locations(2, 1).first
    raise FixtureLocationError, 'Expected a caller in the Ruby fixture' unless site.path == file

    puts [event.method_id, site.lineno, stack.last, target].join("\t")
  end
  stack << target
end

trace.enable { exercise }
