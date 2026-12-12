package com.example;

import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api")
public record ItemController(int id) implements ItemApi {
  public Object list() {
    return null;
  }
}
