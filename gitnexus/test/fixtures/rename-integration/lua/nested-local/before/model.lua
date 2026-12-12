local function outer()
  local function helper(x)
    return x + 1
  end
  return helper(2)
end
