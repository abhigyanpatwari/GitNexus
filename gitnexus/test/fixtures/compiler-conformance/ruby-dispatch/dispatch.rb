class Delivery
  def send_now
    :standard
  end

  def audit
    :recorded
  end
end

class Express < Delivery
  def send_now
    :express
  end

  def dispatch
    send_now()
    self.audit()
  end
end

class Archive
  def send_now
    :archived
  end
end

def exercise
  standard = Delivery.new
  express = Express.new
  standard.send_now()
  standard.send_now()
  express.send_now()
  standard.audit()
  express.audit()
  express.dispatch()
end
