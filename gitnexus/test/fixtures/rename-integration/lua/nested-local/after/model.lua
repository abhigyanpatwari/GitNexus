local function outer()
  local function compute(x)
    return x + 1
  end
  return compute(2)
end
