class Animal
  def talk(volume)
    volume
  end
end
class Dog < Animal
  def talk(volume)
    super(volume)
    super
  end
end
class Other
  def speak; end
end
Dog.new.talk(1)
