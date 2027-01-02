module Loud
  attr_reader :talk
end
class Dog
  include Loud
  def speak
    defined?(super())
  end
end
