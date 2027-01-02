class Animal
  def speak; end
end
module Loud
  attr_reader :talk
end
class Dog < Animal
  include Loud
  def speak
    super
  end
end
