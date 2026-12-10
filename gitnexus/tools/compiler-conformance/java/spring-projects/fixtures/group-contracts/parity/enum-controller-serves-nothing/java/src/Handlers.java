package com.example;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/e")
public enum Handlers {
  ONE;

  @GetMapping("/enum")
  public String enumRoute() {
    return "";
  }
}
