class Animal
  def speak(volume)
    volume
  end
end
class Dog < Animal
  def speak(volume)
    super(volume)
    super
  end
end
class Other
  def speak; end
end
Dog.new.speak(1)
